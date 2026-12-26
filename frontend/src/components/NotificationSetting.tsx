import { useState } from "react";
import { tr } from "../lib/i18n.ts";
import { setSystemNotifications, systemNotificationsEnabled } from "../lib/systemNotifications";
import { SettingsRow, SettingsSwitch } from "./SettingsControls";

export function NotificationSetting() {
  const [enabled, setEnabled] = useState(systemNotificationsEnabled);
  const [denied, setDenied] = useState(false);
  const [busy, setBusy] = useState(false);
  const change = async (checked: boolean) => {
    if (busy) return;
    setBusy(true);
    const next = await setSystemNotifications(checked);
    setEnabled(next);
    setDenied(checked && !next);
    setBusy(false);
  };
  return <SettingsRow label={tr("系统通知")} htmlFor="system-notifications" description={<>
    {tr("传输结束、监控告警及运行满 30 秒的命令结束时提醒。命令提醒需开启命令记录。通知不含主机名、文件名或命令内容。")}
    {denied && <div role="status" className="danger-text">{tr("系统通知未开启，请检查系统通知权限。应用内提醒不受影响。")}</div>}
  </>}>
    <SettingsSwitch id="system-notifications" label={tr("系统通知")} checked={enabled} onChange={change} />
  </SettingsRow>;
}
