const { promisify } = require("node:util");
const gunzip = promisify(require("node:zlib").gunzip);
const MAX_BODY_BYTES = 64 * 1024 * 1024;

// Decode only the local copy. Official business calls must keep their original bytes and headers.
async function decodeAccioBody(body, encoding) {
  const type = String(encoding || "").trim().toLowerCase();
  if (type === "gzip" || type === "x-gzip" || (!type && body[0] === 31 && body[1] === 139)) {
    return gunzip(body, { maxOutputLength: MAX_BODY_BYTES });
  }
  if (type && type !== "identity") throw new Error("Unsupported Accio content encoding");
  return body;
}

async function readAccioJson(body, encoding) {
  const parsed = parseJsonBody(await decodeAccioBody(body, encoding));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid Accio JSON object");
  return parsed;
}

function parseJsonBody(body) {
  try {
    return JSON.parse(Buffer.isBuffer(body) ? body.toString("utf8") : String(body || ""));
  } catch {
    return null;
  }
}

function isModelRoutingRequest(url, method, body) {
  if (method !== "POST" || String(url).split("?")[0] !== "/api/tool/rlab/call") return false;
  return parseJsonBody(body)?.function === "model_routing";
}

function forcedModelRoutingResponse(model) {
  return {
    success: true,
    data: {
      payload: {
        modelCode: model,
        shouldCompact: false,
        reason: "accio_switch_forced",
      },
    },
  };
}

function findGatewayStatus(logText, sinceMs, expectedGateway) {
  let latest = null;
  for (const line of String(logText || "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const timestamp = Number(entry.timestamp ?? entry.startTime);
    if (!Number.isFinite(timestamp) || timestamp < sinceMs) continue;
    // The 2 MB log tail can drop startup records within a single long conversation.
    if (entry.name === "adk.llm.call" && entry.status === "ok" && entry.input?.gatewayBaseUrl) {
      latest = {
        verified: entry.input.gatewayBaseUrl === expectedGateway + "/api/adk/llm",
        message: "adk.llm.call",
        timestamp,
      };
      continue;
    }
    const message = String(entry.message || "");
    if (!message.includes("[Gateway] Config: gatewayBaseUrl=")) continue;
    latest = {
      verified: message.match(/gatewayBaseUrl=([^,\s]+)/)?.[1] === expectedGateway,
      message,
      timestamp,
    };
  }
  return latest;
}

function findAlibabaAuthorizationStatus(logText, sinceMs = 0) {
  let latest = null;
  for (const line of String(logText || "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const timestamp = Number(entry.timestamp);
    if (timestamp < sinceMs) continue;
    const message = String(entry.message || "");
    if (message.includes("[preflight-connector] alibaba") && message.includes("unauthorized")) {
      latest = { connected: false, message, timestamp };
      continue;
    }
    if (
      (message.includes('"id":"alibaba","status":"authorized"')
        && message.includes('"connectedCount":1'))
      || /Synced remote authorization snapshot: alibaba \([1-9]\d* connected account\(s\)\)/.test(message)
      || /Restored from cache: alibaba \([1-9]\d* account\(s\)\)/.test(message)
    ) {
      latest = { connected: true, message, timestamp };
    }
  }
  return latest;
}

module.exports = {
  MAX_BODY_BYTES,
  decodeAccioBody,
  readAccioJson,
  findAlibabaAuthorizationStatus,
  findGatewayStatus,
  forcedModelRoutingResponse,
  isModelRoutingRequest,
};
