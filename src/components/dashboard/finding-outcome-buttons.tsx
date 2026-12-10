"use client";

import { useState } from "react";
import { AlertTriangle, Check, Loader2, XCircle } from "lucide-react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { FindingOutcome } from "@/services/knowledge-base";

export interface FindingOutcomeButtonsProps {
  analysisId: string;
  findingId: string;
  initialOutcome?: FindingOutcome | null;
}

export function FindingOutcomeButtons({
  analysisId,
  findingId,
  initialOutcome = null,
}: FindingOutcomeButtonsProps) {
  const target = `${analysisId}:${findingId}`;
  const [localOutcome, setLocalOutcome] = useState<{
    target: string;
    outcome: FindingOutcome;
  } | null>(null);
  const [busyOutcome, setBusyOutcome] = useState<FindingOutcome | null>(null);
  const [errorState, setErrorState] = useState<{
    target: string;
    message: string;
  } | null>(null);

  const selectedOutcome =
    localOutcome?.target === target ? localOutcome.outcome : initialOutcome;
  const errorMessage =
    errorState?.target === target ? errorState.message : null;

  async function submitOutcome(outcome: "confirmed_issue" | "false_positive") {
    setBusyOutcome(outcome);
    setErrorState(null);
    try {
      const res = await fetch(`/api/analysis/${analysisId}/outcomes`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ findingId, outcome }),
      });
      let body: { error?: string; code?: string } = {};
      try {
        body = (await res.json()) as { error?: string; code?: string };
      } catch {
        // non-JSON response
      }
      if (!res.ok) {
        const message =
          body.error ??
          (res.status === 503
            ? "Knowledge base migration is not applied yet."
            : "Failed to save finding feedback");
        setErrorState({ target, message });
        return;
      }
      setLocalOutcome({ target, outcome });
    } catch (err) {
      setErrorState({
        target,
        message:
          err instanceof Error
            ? err.message
            : "Failed to save finding feedback",
      });
    } finally {
      setBusyOutcome(null);
    }
  }

  return (
    <div className="space-y-1.5 border-t border-border/50 pt-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busyOutcome !== null}
          aria-pressed={selectedOutcome === "confirmed_issue"}
          className={cn(
            selectedOutcome === "confirmed_issue" &&
              "border-emerald-600/50 bg-emerald-500/15 text-emerald-950 hover:bg-emerald-500/20 dark:border-emerald-500/50 dark:bg-emerald-500/20 dark:text-emerald-100",
          )}
          onClick={() => {
            void submitOutcome("confirmed_issue");
          }}
        >
          {busyOutcome === "confirmed_issue" ? (
            <Loader2 data-icon="inline-start" className="animate-spin" />
          ) : (
            <Check data-icon="inline-start" />
          )}
          Confirmed issue
        </Button>

        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busyOutcome !== null}
          aria-pressed={selectedOutcome === "false_positive"}
          className={cn(
            selectedOutcome === "false_positive" &&
              "border-amber-600/50 bg-amber-500/15 text-amber-950 hover:bg-amber-500/20 dark:border-amber-500/50 dark:bg-amber-500/20 dark:text-amber-100",
          )}
          onClick={() => {
            void submitOutcome("false_positive");
          }}
        >
          {busyOutcome === "false_positive" ? (
            <Loader2 data-icon="inline-start" className="animate-spin" />
          ) : (
            <XCircle data-icon="inline-start" />
          )}
          False positive
        </Button>
      </div>

      {errorMessage ? (
        <p
          role="alert"
          className="flex items-start gap-1.5 text-xs text-destructive"
        >
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          <span>{errorMessage}</span>
        </p>
      ) : null}
    </div>
  );
}
