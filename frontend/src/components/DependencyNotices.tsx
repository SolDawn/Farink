import { useState } from "react";
import { tr } from "../lib/i18n";

// The release build prepares one catalog per host. Do not include another
// platform's licenses in the app, or parse the text on the startup path.
const catalog = import.meta.env.MODE === "harmonyos"
  ? import.meta.glob<string>("../generated/harmonyos.txt", { query: "?raw", import: "default" })
  : import.meta.glob<string>("../generated/desktop.txt", { query: "?raw", import: "default" });
const load = Object.values(catalog)[0];

export function DependencyNotices() {
  const [content, setContent] = useState("");
  if (!load) return null;
  return <details className="settings-license" onToggle={event => {
    if (event.currentTarget.open && !content) {
      void load().then(setContent).catch(() => setContent(tr("许可文件读取失败")));
    }
  }}>
    <summary>{tr("第三方组件许可")}</summary>
    <pre tabIndex={0}>{content}</pre>
  </details>;
}
