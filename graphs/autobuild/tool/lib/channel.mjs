import { createConnection } from "node:net";

// Per-run socket. The host derives the run identity from the listener.
export function request(message) {
  return new Promise((resolve, reject) => {
    const client = createConnection("/run/autobuild.sock");
    let response = "";
    client.setTimeout(5000, () => client.destroy(new Error("coordinator timed out")));
    client.on("error", reject);
    client.on("connect", () => client.write(JSON.stringify(message) + "\n"));
    client.on("data", chunk => { response += chunk; });
    client.on("end", () => {
      try { resolve(JSON.parse(response)); } catch { reject(new Error("invalid coordinator response")); }
    });
  });
}
