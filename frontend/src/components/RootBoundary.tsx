import { tr } from "../lib/i18n.ts";
import { Component, type ReactNode } from "react";

export class RootBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() { return { failed: true }; }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="root-failure" role="alert">
        <p>{tr("Farink 界面出现异常，已停止渲染。本地草稿仍保留在应用数据中。")}</p>
        <button className="btn small" type="button" data-initial-focus="" onClick={() => window.location.reload()}>
          {tr("重新加载")}
        </button>
      </div>
    );
  }
}
