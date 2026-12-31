import React from "react";
import { ChevronLeftIcon } from "./Icons";

export interface CommanderOrigin {
  key: string;
  label: string;
  isCurrent: boolean;
  host?: string;
}

export interface CommanderReturnProps {
  commander: CommanderOrigin;
  onReturn: () => void;
}

export function CommanderReturnCapsule({ commander, onReturn }: CommanderReturnProps) {
  const context = commander.isCurrent ? "Current session" : commander.host;
  const title = `Back to Commander ${commander.label}${context ? ` (${context})` : ""}`;
  return (
    <span className="commander-return-slot">
      <button type="button" className="commander-return-capsule" onClick={onReturn} aria-label={title} title={title}>
        <ChevronLeftIcon size={13} />
        <span className="commander-piece" aria-hidden="true">♞</span>
        <span className="capsule-label-wrap">
          <span className="capsule-label-clip">
            <span className="capsule-label">{commander.label}</span>
          </span>
        </span>
      </button>
    </span>
  );
}
