// 代理管理器统一状态缺省块适配层：遵循用户审定的 D + E 融合定稿（点阵微光晕 + default/compact 双密度），
// 直接复用 assets/harness/style.css 共享区块中的 .ui-state-block* 样式。

import { AlertTriangle, FolderOpen, Lock, Search } from "lucide-react";
import * as React from "react";
import { CometSpinnerSvg } from "./CometSpinnerSvg";
import type { HarnessStateBlockDensity, HarnessStateBlockKind } from "@harness-ui/state-block.js";

export type { HarnessStateBlockDensity, HarnessStateBlockKind };

export interface HarnessStateBlockProps extends Omit<React.HTMLAttributes<HTMLElement>, "title"> {
  kind?: HarnessStateBlockKind;
  density?: HarnessStateBlockDensity;
  title?: React.ReactNode;
  description?: React.ReactNode;
  icon?: React.ReactNode;
  actions?: React.ReactNode;
}

function renderDefaultIcon(kind: HarnessStateBlockKind): React.ReactNode {
  switch (kind) {
    case "no-results":
      return <Search aria-hidden="true" />;
    case "error":
      return <AlertTriangle aria-hidden="true" />;
    case "permission":
      return <Lock aria-hidden="true" />;
    default:
      return <FolderOpen aria-hidden="true" />;
  }
}

export function HarnessStateBlock({
  kind = "empty",
  density = "default",
  title,
  description,
  icon,
  actions,
  className = "",
  role,
  ...rest
}: HarnessStateBlockProps) {
  const resolvedRole = role ?? (kind === "error" ? "alert" : "status");
  return (
    <section
      {...rest}
      role={resolvedRole}
      aria-live={kind === "loading" ? "polite" : undefined}
      className={[
        "ui-state-block",
        `ui-state-block--${kind}`,
        density === "compact" ? "ui-state-block--compact" : "",
        className,
      ]
        .filter(Boolean)
        .join(" ")}
    >
      <div className="ui-state-main">
        {kind === "loading" ? (
          <span className="ui-state-spinner-slot" aria-hidden="true">
            <span className="ui-spinner">
              <CometSpinnerSvg />
            </span>
          </span>
        ) : (
          <span className="ui-state-icon" aria-hidden="true">
            {icon ?? renderDefaultIcon(kind)}
          </span>
        )}
        <div className="ui-state-copy">
          {title ? <strong className="ui-state-title">{title}</strong> : null}
          {description ? <p className="ui-state-desc">{description}</p> : null}
        </div>
      </div>
      {actions ? <div className="ui-state-actions">{actions}</div> : null}
    </section>
  );
}
