/** How to connect an AI tool to mcp.zpkg.net. Anybody can read it. */

import { escape, page } from "./pages.js";

const ADDRESS = "https://mcp.zpkg.net/mcp";
const TOKEN = "YOUR_TOKEN";
const headers = { Authorization: `Bearer ${TOKEN}` };
const code = (text) => `<pre>${escape(text)}</pre>`;
const json = (value) => code(JSON.stringify(value, null, 2));

export function mcpPage({ user }) {
  const create = (text) => `<a href="/tokens?for=mcp">${text}</a>`;
  return page(
    "Use zpkg from your AI tool",
    `<p>Your AI tool can search the registry for you: ask it for a package that does what you need. It connects to
       <code>${ADDRESS}</code> with MCP, the Model Context Protocol. It can only read, and never publishes or changes anything.</p>
     <h2>1. Create a token</h2>
     <p>${user ? `${create("Create a token")} that may only search and read.` : `You need an account. <a href="/">Sign in</a>, then ${create("create a token")} that may only search and read.`}
       Keep it to yourself, like a password.</p>
     <h2>2. Connect your tool</h2>
     <p>Put your token in place of <code>${TOKEN}</code>.</p>
     <h3>Claude Code</h3>${code(`claude mcp add --transport http zpkg ${ADDRESS} \\\n  --header "Authorization: Bearer ${TOKEN}"`)}
     <h3>Cursor</h3><p>In <code>~/.cursor/mcp.json</code>:</p>${json({ mcpServers: { zpkg: { url: ADDRESS, headers } } })}
     <h3>VS Code</h3><p>In <code>.vscode/mcp.json</code>. Do not commit the file with your token in it.</p>
     ${json({ servers: { zpkg: { type: "http", url: ADDRESS, headers } } })}
     <p>Other tools work too, if they support MCP over HTTP and let you set a header. Tools that only offer a sign-in window do not work yet.</p>
     <h2>3. Ask</h2>
     <ul><li>“Find a zpkg package that parses dates with time zones.”</li>
       <li>“Show me the versions of @org.project.name on zpkg.”</li>
       <li>“Which organizations on zpkg make database tools?”</li>
       <li>“Did the security scan find anything in @org.project.name? Show me its README.”</li>
       <li>“Which zpkg packages do my organizations have?”</li></ul>
     <h2>Good to know</h2>
     <ul><li>A new package can be found by its name right away, and by what it does after a few minutes.</li>
       <li>One account may send 60 requests a minute.</li>
       <li>Descriptions and files are written by the people who publish packages. Look at a package before you use it. A security scan without findings does not prove that it is safe.</li>
       <li>To disconnect a tool, <a href="/tokens">revoke its token</a>.</li></ul>`,
    { user, open: true },
  );
}
