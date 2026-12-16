import type { TeamDto } from "@hark/contracts";
import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { AppState } from "react-native";
import { api } from "./api";
import { ApiError, failureText } from "./api-error";
import { haptic } from "./haptics";
import { markTested, pendingTestPage, setPendingTestPage, testedAt } from "./setup";

/** How often a ringing test page is checked while the app is open. */
const POLL_MS = 3000;
/** Phone and server clocks may disagree a little. */
const CLOCK_SKEW_MS = 30_000;

interface TestGroup {
  id: string;
  teamId: string;
}

export type TestPageStatus =
  | { kind: "idle"; error: string | null }
  | { kind: "sending" }
  | { kind: "ringing" }
  | { kind: "done"; at: string };

/**
 * The group a test page goes to: the first on-call group whose rotation
 * has this person, else the first group of their first paging team.
 */
async function testGroup(teams: TeamDto[], userId: string): Promise<TestGroup | null> {
  let fallback: TestGroup | null = null;
  for (const team of teams) {
    const { groups } = await api.listOncallGroups(team.id);
    const mine = groups.find((group) =>
      group.rotation.members.some((member) => member.userId === userId),
    );
    if (mine) return { id: mine.id, teamId: team.id };
    const first = groups[0];
    if (first) fallback ??= { id: first.id, teamId: team.id };
  }
  return fallback;
}

/**
 * What a send without an answer did: the page may have gone out and be
 * ringing (the ID of this person's open test page on the group), or already
 * be acknowledged from the lock screen (when); `null` when it never went out.
 */
async function lostTestPage(
  group: TestGroup,
  userId: string,
  sentAt: number,
): Promise<{ ringing: string } | { done: string } | null> {
  const { pages } = await api.getMyOncall();
  const open = pages.find((page) => page.test && page.groupId === group.id);
  if (open) return { ringing: open.id };
  const { members } = await api.getTeam(group.teamId);
  const at = members.find((member) => member.userId === userId)?.readiness?.lastTestAcknowledgedAt;
  return at && Date.parse(at) >= sentAt - CLOCK_SKEW_MS ? { done: at } : null;
}

function initialStatus(): TestPageStatus {
  const at = testedAt();
  if (at) return { kind: "done", at };
  return pendingTestPage() ? { kind: "ringing" } : { kind: "idle", error: null };
}

/**
 * Set Up's last paging step: a test page that rings only this person, with
 * the real page push, so they hear a page before a real one comes. The page
 * it sent is kept across launches; while it rings it is checked every few
 * seconds and whenever the app comes back (acknowledged from the lock
 * screen while the app was in the background). Once acknowledged, this
 * device counts as proven, per install (`markTested`).
 */
export function useTestPage(
  teams: TeamDto[],
  userId: string | undefined,
): [TestPageStatus, () => Promise<void>] {
  const [status, setStatus] = useState<TestPageStatus>(initialStatus);

  const check = useCallback(async () => {
    const pageId = pendingTestPage();
    if (!pageId) return;
    try {
      const { page } = await api.getPage(pageId);
      if (page.acknowledgedAt) {
        markTested(page.acknowledgedAt);
        haptic.success();
        setStatus({ kind: "done", at: page.acknowledgedAt });
      } else if (page.status !== "triggered") {
        // Closed unanswered (after 15 minutes) or replaced by a newer test.
        setPendingTestPage(null);
        setStatus({
          kind: "idle",
          error: "The test page ended before it was acknowledged. Send another.",
        });
      }
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 404) {
        setPendingTestPage(null);
        setStatus({ kind: "idle", error: null });
      }
      // Offline: it keeps ringing and is checked again.
    }
  }, []);

  const ringing = status.kind === "ringing";
  useFocusEffect(
    useCallback(() => {
      if (ringing) void check();
    }, [ringing, check]),
  );
  useEffect(() => {
    if (!ringing) return;
    const interval = setInterval(() => void check(), POLL_MS);
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") void check();
    });
    return () => {
      clearInterval(interval);
      subscription.remove();
    };
  }, [ringing, check]);

  const send = useCallback(async () => {
    if (!userId) return;
    setStatus({ kind: "sending" });
    let group: TestGroup | null = null;
    const sentAt = Date.now();
    try {
      group = await testGroup(teams, userId);
      if (!group) {
        setStatus({ kind: "idle", error: "There’s no on-call group to page yet." });
        return;
      }
      const { page } = await api.sendTestPage(group.id);
      setPendingTestPage(page.id);
      setStatus({ kind: "ringing" });
    } catch (cause) {
      // No answer: without a look, a phone that is ringing would never count
      // as tested, and sending again would ring it a second time.
      const lost =
        group && !(cause instanceof ApiError)
          ? await lostTestPage(group, userId, sentAt).catch(() => null)
          : null;
      if (lost && "ringing" in lost) {
        setPendingTestPage(lost.ringing);
        setStatus({ kind: "ringing" });
        return;
      }
      if (lost) {
        markTested(lost.done);
        haptic.success();
        setStatus({ kind: "done", at: lost.done });
        return;
      }
      setStatus({
        kind: "idle",
        error:
          cause instanceof ApiError && cause.status === 429
            ? "Too many pages just now. Try again in a minute."
            : failureText(
                cause,
                "Couldn’t send the test page. Check your connection, then try again.",
              ),
      });
    }
  }, [teams, userId]);

  return [status, send];
}
