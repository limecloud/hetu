import React, { type ReactNode } from "react";

export function SettingsGroup({ title, description, action, children, footer, bodyClassName = "" }: {
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  bodyClassName?: string;
}) {
  return <section className="settings-group" data-settings-group="">
    <header className="settings-group-heading">
      <div><h3>{title}</h3>{description && <p>{description}</p>}</div>
      {action && <div className="settings-group-action">{action}</div>}
    </header>
    <div className={"settings-group-card " + bodyClassName} data-settings-group-card="">{children}</div>
    {footer && <div className="settings-group-footer">{footer}</div>}
  </section>;
}
