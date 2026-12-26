import { tr } from "../lib/i18n.ts";
export function UnsavedFiles({ paths }: { paths: string[] }) {
  if (!paths.length) return null;
  if (paths.length === 1) return <p className="draft-path">{tr("尚未保存：")}{paths[0]}</p>;
  return (
    <details className="draft-paths">
      <summary>{paths.length} {tr("个文件尚未保存")}</summary>
      <ul>{paths.map((path) => <li key={path}>{path}</li>)}</ul>
    </details>
  );
}
