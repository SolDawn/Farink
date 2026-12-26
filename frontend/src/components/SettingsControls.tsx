import { tr } from "../lib/i18n.ts";
import type { ReactNode } from "react";

export function SettingsCard({
  title,
  description,
  actions,
  children,
}: {
  title?: string;
  description?: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="settings-card">
      {title && (
        <header className="settings-card-head">
          <div>
            <h3>{title}</h3>
            {description && <p className="settings-note">{description}</p>}
          </div>
          {actions}
        </header>
      )}
      {children}
    </div>
  );
}

export function SettingsRow({
  label,
  description,
  htmlFor,
  children,
}: {
  label: string;
  description?: ReactNode;
  htmlFor?: string;
  children?: ReactNode;
}) {
  return (
    <div className="settings-item">
      <div>
        {htmlFor ? (
          <label className="settings-item-title" htmlFor={htmlFor}>{label}</label>
        ) : (
          <span className="settings-item-title">{label}</span>
        )}
        {description && <div className="settings-note">{description}</div>}
      </div>
      {children != null && <div className="settings-control">{children}</div>}
    </div>
  );
}

export function SettingsSwitch({
  id,
  label,
  checked,
  onChange,
}: {
  id?: string;
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="settings-switch">
      <input
        id={id}
        type="checkbox"
        role="switch"
        aria-label={label}
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span className="settings-switch-track" aria-hidden="true">{checked ? tr("开") : tr("关")}</span>
    </label>
  );
}

export function SettingsChoices<T extends string>({
  label,
  choices,
  value,
  onChange,
}: {
  label: string;
  choices: { id: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <div className="settings-choices" role="group" aria-label={label}>
      {choices.map((choice) => (
        <button
          key={choice.id}
          type="button"
          aria-pressed={choice.id === value}
          onClick={() => onChange(choice.id)}
        >
          {choice.label}
        </button>
      ))}
    </div>
  );
}
