// Files the viewer hands to an agent through the MCP interface (docs/mcp.md
// §5, Speech): a tool keeps the bytes here and gives the agent a URL to GET
// them from (/mcp/file/<route>/<id>), which the relay or the desktop app
// passes to the page (bridge.js). The id is random: the URL is its own
// permission, as an upload's is. Files are kept in the page for 30 minutes,
// the newest few only.

export const FILE_TTL = 30 * 60; // seconds
const KEEP = 12;

export class Files {
  /** @param base  () => the URL files are fetched from, up to the id ("…/mcp/file/<route>") */
  constructor({ base }) {
    this.base = base;
    this.list_ = new Map(); // id -> { bytes, type, name, created }
  }

  sweep() {
    const now = Date.now();
    for (const [id, f] of this.list_) if (now - f.created > FILE_TTL * 1000) this.list_.delete(id);
    while (this.list_.size > KEEP) this.list_.delete(this.list_.keys().next().value);
  }

  /** Keep a file for an agent to fetch: { url, name, bytes, expiresIn }. */
  put(bytes, type, name) {
    const id = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
    this.list_.set(id, { bytes, type, name, created: Date.now() });
    this.sweep();
    return { url: `${this.base()}/${id}`, name, bytes: bytes.length, expiresIn: FILE_TTL };
  }

  /** The file with this id ({ bytes, type, name }), or null. */
  get(id) {
    this.sweep();
    return this.list_.get(String(id)) || null;
  }
}
