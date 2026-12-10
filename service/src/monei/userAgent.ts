import app from "../../package.json" with { type: "json" };

export function buildMoneiUserAgent({ version = app.version, node = process.versions.node } = {}): string {
  return `MONEI/Holded/${version} (Node v${node})`;
}
