import { useEffect, useState } from "react";
import { Badge, Button, Surface, Text } from "@cloudflare/kumo";
import {
  CheckCircleIcon,
  CircleIcon,
  CircleNotchIcon,
  XCircleIcon
} from "@phosphor-icons/react";
import type { TriageRun } from "./server";
import type { DiagnosisEdits } from "./diagnose";
import { CATEGORIES } from "./triage";

const STAGES = [
  { key: "extract", label: "Extract error signature" },
  { key: "search", label: "Search team memory" },
  { key: "diagnose", label: "Diagnose with Llama 3.3" },
  { key: "approval", label: "Wait for your approval" },
  { key: "save", label: "Save to memory" }
] as const;

const STATUS_BADGE: Record<
  TriageRun["status"],
  { label: string; variant: "primary" | "secondary" | "destructive" }
> = {
  running: { label: "Running", variant: "secondary" },
  awaiting_approval: { label: "Needs your review", variant: "primary" },
  saving: { label: "Saving", variant: "secondary" },
  saved: { label: "Saved to memory", variant: "primary" },
  rejected: { label: "Rejected, not saved", variant: "secondary" },
  error: { label: "Error", variant: "destructive" }
};

const fieldClass =
  "w-full px-3 py-1.5 text-sm rounded-lg border border-kumo-line bg-kumo-base text-kumo-default focus:outline-none focus:ring-1 focus:ring-kumo-accent";

function StageIcon({ state }: { state?: "running" | "complete" }) {
  if (state === "complete")
    return <CheckCircleIcon size={16} className="text-kumo-success" />;
  if (state === "running")
    return (
      <CircleNotchIcon size={16} className="text-kumo-accent animate-spin" />
    );
  return <CircleIcon size={16} className="text-kumo-inactive" />;
}

export function TriageCard({
  run,
  onApprove,
  onReject
}: {
  run: TriageRun;
  /** Resolves to a message to show when the approval was refused */
  onApprove: (edits: DiagnosisEdits) => Promise<string | undefined>;
  onReject: () => void;
}) {
  const d = run.diagnosis;
  const [category, setCategory] = useState(d?.category ?? "unknown");
  const [rootCause, setRootCause] = useState(d?.rootCause ?? "");
  const [fix, setFix] = useState(d?.fix ?? "");
  const [filled, setFilled] = useState(Boolean(d));
  const [notice, setNotice] = useState<string | undefined>();

  // Fill the form once, when the diagnosis first arrives, so later state
  // updates do not overwrite what the person is typing
  useEffect(() => {
    if (!d || filled) return;
    setFilled(true);
    setCategory(d.category);
    setRootCause(d.rootCause);
    setFix(d.fix);
  }, [d, filled]);

  const badge = STATUS_BADGE[run.status];
  const editable = run.status === "awaiting_approval";

  return (
    <Surface className="px-4 py-3 rounded-xl ring-2 ring-kumo-accent space-y-3">
      <div className="flex items-center justify-between gap-2">
        <Text size="sm" bold>
          Triage workflow
        </Text>
        <Badge variant={badge.variant}>{badge.label}</Badge>
      </div>

      <ol className="space-y-1">
        {STAGES.map(({ key, label }) => (
          <li key={key} className="flex items-center gap-2">
            <StageIcon state={run.stages[key]} />
            <Text size="xs" variant="secondary">
              {label}
            </Text>
          </li>
        ))}
      </ol>

      {run.headline && (
        <div>
          <Text size="xs" variant="secondary" bold>
            Error found
          </Text>
          <div className="font-mono text-xs break-all text-kumo-default">
            {run.headline}
            {run.exitCode != null && ` (exit code ${run.exitCode})`}
          </div>
        </div>
      )}

      {run.matches && (
        <div>
          <Text size="xs" variant="secondary" bold>
            Team memory
            {run.matches.length > 0 &&
              (run.memorySource === "keyword"
                ? " (keyword search)"
                : " (Vectorize)")}
          </Text>
          {run.matches.length === 0 ? (
            <Text size="xs" variant="secondary">
              No similar past incidents. This looks new.
            </Text>
          ) : (
            <ul className="space-y-1">
              {run.matches.map((m) => (
                <li key={m.id} className="text-xs text-kumo-default">
                  <span className="font-mono">{m.score.toFixed(2)}</span>{" "}
                  {m.headline}{" "}
                  <Badge variant="secondary">
                    {m.source === "seed" ? "sample" : "saved by a visitor"}
                  </Badge>{" "}
                  <span className="text-kumo-inactive">→ {m.fix}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {d && (
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <Text size="xs" variant="secondary" bold>
              Diagnosis
            </Text>
            <Badge variant="secondary">confidence: {d.confidence}</Badge>
          </div>

          {editable ? (
            <>
              <label className="block">
                <Text size="xs" variant="secondary">
                  Category
                </Text>
                <select
                  className={fieldClass}
                  value={category}
                  onChange={(e) =>
                    setCategory(e.target.value as (typeof CATEGORIES)[number])
                  }
                >
                  {CATEGORIES.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block">
                <Text size="xs" variant="secondary">
                  Root cause
                </Text>
                <textarea
                  className={fieldClass}
                  rows={2}
                  value={rootCause}
                  onChange={(e) => setRootCause(e.target.value)}
                />
              </label>
              <label className="block">
                <Text size="xs" variant="secondary">
                  Fix
                </Text>
                <textarea
                  className={fieldClass}
                  rows={2}
                  value={fix}
                  onChange={(e) => setFix(e.target.value)}
                />
              </label>
            </>
          ) : (
            <div className="text-sm text-kumo-default space-y-1">
              <div>
                <b>Category:</b> {d.category}
              </div>
              <div>
                <b>Root cause:</b> {d.rootCause}
              </div>
              <div>
                <b>Fix:</b> {d.fix}
              </div>
            </div>
          )}

          {d.evidence.length > 0 && (
            <div>
              <Text size="xs" variant="secondary" bold>
                Evidence from the log
              </Text>
              <pre className="font-mono text-xs whitespace-pre-wrap break-all text-kumo-default">
                {d.evidence.join("\n")}
              </pre>
            </div>
          )}
          {d.missingInformation && (
            <Text size="xs" variant="secondary">
              Missing: {d.missingInformation}
            </Text>
          )}
        </div>
      )}

      {editable && (
        <div className="flex gap-2">
          <Button
            variant="primary"
            size="sm"
            icon={<CheckCircleIcon size={14} />}
            onClick={async () => {
              setNotice(undefined);
              setNotice(await onApprove({ category, rootCause, fix }));
            }}
          >
            Approve and save
          </Button>
          <Button
            variant="secondary"
            size="sm"
            icon={<XCircleIcon size={14} />}
            onClick={onReject}
          >
            Reject
          </Button>
        </div>
      )}

      {editable && notice && (
        <Text size="xs" variant="secondary">
          {notice}
        </Text>
      )}

      {run.status === "error" && run.error && (
        <Text size="xs" variant="secondary">
          {run.error}
        </Text>
      )}
    </Surface>
  );
}
