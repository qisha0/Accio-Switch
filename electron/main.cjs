const { app, BrowserWindow, ipcMain, Menu, safeStorage, shell, Tray } = require("electron");
const { execFile, spawn } = require("node:child_process");
const crypto = require("node:crypto");
const { promisify } = require("node:util");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { Readable } = require("node:stream");
const packageInfo = require("../package.json");
const {
  accioToOpenAI,
  providerContextWindow, contextForModel, summaryBudget, isCompaction, applySummaryBudget, finishSummary,
  buildToolRepairRequest,
  extractImageRequest,
  findInvalidToolCalls,
  imageFrame,
  imageSizeForOpenAI,
  isImageOutputRequest,
  openSseResponse,
  openAIToAccio,
  parseProviderBody,
  sseResponse,
} = require("./protocol.cjs");
const {
  MAX_BODY_BYTES,
  decodeAccioBody,
  readAccioJson,
  findAlibabaAuthorizationStatus,
  findGatewayStatus,
  forcedModelRoutingResponse,
  isModelRoutingRequest,
} = require("./routing.cjs");

const PROVIDER_REQUEST_LIMITS = [
  {
    label: "standard",
    maxRequestChars: 120000,
    options: {},
  },
  {
    label: "compact",
    maxRequestChars: 120000,
    options: {
      maxToolContentChars: 12 * 1024,
      maxTextContentChars: 48 * 1024,
      maxOutputTokens: 8192,
      maxToolDescriptionChars: 800,
      maxSchemaDescriptionChars: 300,
      maxSchemaExampleChars: 400,
    },
  },
  {
    label: "aggressive",
    maxRequestChars: 70000,
    options: {
      maxToolContentChars: 5 * 1024,
      maxTextContentChars: 20 * 1024,
      maxOutputTokens: 4096,
      maxToolDescriptionChars: 420,
      maxSchemaDescriptionChars: 180,
      maxSchemaExampleChars: 180,
    },
  },
  {
    label: "emergency",
    maxRequestChars: 42000,
    options: {
      maxToolContentChars: 2 * 1024,
      maxTextContentChars: 10 * 1024,
      maxOutputTokens: 2048,
      maxToolDescriptionChars: 240,
      maxSchemaDescriptionChars: 120,
      maxSchemaExampleChars: 120,
    },
  },
];
const ENDPOINT_TEST_TIMEOUT_MS = 20_000;
const BRIDGE_PORT_SEARCH_LIMIT = 20;
const SSE_HEARTBEAT_INTERVAL_MS = 15_000;

const DEFAULT_CONFIG = {
  mode: "custom",
  provider: "OpenAI Compatible",
  baseUrl: "https://api.openai.com/v1",
  model: "gpt-4.1-mini",
  embeddingModel: "text-embedding-3-small",
  cachedModels: [],
  contextOverrides: {},
  summaryMaxTokens: 2000,
  modelsLastFetchedAt: "",
  apiKey: "",
  apiKeyConfigured: false,
  imageEnabled: false,
  imageProtocol: "chat-completions",
  imageBaseUrl: "",
  imageModel: "",
  cachedImageModels: [],
  imageModelsLastFetchedAt: "",
  imageApiKey: "",
  imageApiKeyConfigured: false,
  imageReuseChatKey: false,
  autoStartBridge: true,
  bridgePort: 8787,
  officialGateway: "https://phoenix-gw.alibaba.com",
  accioPath: path.join(process.env.LOCALAPPDATA || "", "Programs", "Accio", "Accio.exe"),
  updateFeedUrl: "",
  updateCheckOnStart: false,
};

let config = { ...DEFAULT_CONFIG };
const profileFields = require("./profile-fields.json");
let providerProfiles = [];
let apiKey = "";
let imageApiKey = "";
let bridgeServer = null;
let logs = [];
let mainWindow = null;
let tray = null;
let trayHintShown = false;
let accioRoutingVerified = false;
let alibabaAccountConnected = false;
const execFileAsync = promisify(execFile);

const allowMultipleInstances = Boolean(process.env.ACCIO_SWITCH_CAPTURE || process.env.ACCIO_SWITCH_SMOKE);
// A smoke run must never use or modify the live profile, even if the live bridge is running.
if (process.env.ACCIO_SWITCH_SMOKE) {
  const profile = fs.mkdtempSync(path.join(app.getPath("temp"), "switch-smoke-"));
  app.setPath("userData", profile);
  app.setPath("sessionData", profile);
}
const singleInstanceLock = allowMultipleInstances || app.requestSingleInstanceLock();
if (!singleInstanceLock) {
  app.quit();
}

function now() {
  return new Date().toLocaleTimeString("en-GB", { hour12: false });
}

function log(level, message) {
  const safeMessage = String(message).replace(/sk-[A-Za-z0-9_-]+/g, "sk-[redacted]");
  logs.push({ time: now(), level, message: safeMessage });
  logs = logs.slice(-300);
  try {
    if (app.isReady()) {
      fs.appendFileSync(storagePaths().log, `${JSON.stringify({ at: new Date().toISOString(), level, message: safeMessage })}\n`);
    }
  } catch {}
}

function storagePaths() {
  const root = app.getPath("userData");
  return {
    config: path.join(root, "config.json"),
    key: path.join(root, "provider-key.bin"),
    imageKey: path.join(root, "image-provider-key.bin"),
    log: path.join(root, "bridge.log"),
    updates: path.join(root, "updates"),
  };
}

function keyFile(profile, image = false) {
  const address = normalizedBaseUrl(profile.baseUrl);
  const scope = [profile.provider, address, image ? normalizedBaseUrl(profile.imageBaseUrl) || address : null];
  const id = crypto.createHash("sha256").update(JSON.stringify(scope)).digest("hex");
  return path.join(app.getPath("userData"), "provider-keys", id + ".bin");
}

function profileMetadata(value) {
  return Object.fromEntries(profileFields.map(k => [k, value[k] ?? DEFAULT_CONFIG[k]]));
}

function rememberProfile(value) {
  if (!normalizedBaseUrl(value.baseUrl)) return providerProfiles;
  const id = keyFile(value);
  return [profileMetadata(value), ...providerProfiles.filter(p => keyFile(p) !== id)];
}

function writeAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + ".tmp";
  fs.writeFileSync(temp, data);
  fs.renameSync(temp, file);
}

function profileKey(value, image, replacement) {
  const file = keyFile(value, image);
  if (replacement) {
    if (!normalizedBaseUrl(value.baseUrl)) throw new Error("请先填写 Base URL 再保存密钥");
    if (!safeStorage.isEncryptionAvailable()) throw new Error("Windows secure storage is not available");
    writeAtomic(file, safeStorage.encryptString(replacement));
    return replacement;
  }
  if (!fs.existsSync(file)) return "";
  if (!safeStorage.isEncryptionAvailable()) throw new Error("Windows secure storage is not available");
  return safeStorage.decryptString(fs.readFileSync(file));
}

function loadConfig() {
  const paths = storagePaths();
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(paths.config, "utf8")) || {};
  } catch {}
  const {providerProfiles: profiles, ...active} = saved;
  config = { ...DEFAULT_CONFIG, ...active, apiKey: "", imageApiKey: "" };
  providerProfiles = Array.isArray(profiles) ? profiles.filter(p => p?.provider && p.baseUrl).map(profileMetadata) : [];
  const loadKey = (image, legacy) => {
    if (!active.provider || !normalizedBaseUrl(active.baseUrl)) return "";
    try {
      const file = keyFile(config, image);
      if (profiles === undefined && fs.existsSync(legacy) && !fs.existsSync(file)) {
        fs.mkdirSync(path.dirname(file), {recursive:true});
        fs.copyFileSync(legacy, file, fs.constants.COPYFILE_EXCL);
      }
      return profileKey(config, image);
    } catch {
      log("WARN", "Could not load saved " + (image ? "image" : "chat") + " key for this endpoint");
      return "";
    }
  };
  apiKey = loadKey(false, paths.key);
  imageApiKey = loadKey(true, paths.imageKey);
  config.apiKeyConfigured = Boolean(apiKey);
  config.imageApiKeyConfigured = Boolean(imageApiKey);
  providerProfiles = rememberProfile(config);
  log("INFO", "Accio Switch initialized");
}

function saveConfig(next) {
  if (next.summaryMaxTokens !== undefined && summaryBudget(next.summaryMaxTokens) !== Number(next.summaryMaxTokens)) {
    throw new Error("摘要上限需要填写 512 到 8192 之间的整数");
  }
  for (const [id, value] of Object.entries(next.contextOverrides || {})) {
    const cached = (next.cachedModels || config.cachedModels).find(m => m.id === id);
    const capacity = providerContextWindow(cached || {id}, next.baseUrl ?? config.baseUrl);
    if (!Number.isInteger(Number(value)) || Number(value) < 32768 || Number(value) > (capacity ?? 2147483647)) {
      throw new Error("请检查 " + id + " 的上下文上限，至少 32768，且不能超过服务商公布的容量");
    }
  }
  const updated = { ...config, ...next, apiKey: "", imageApiKey: "" };
  delete updated.providerProfiles;
  const chatKey = profileKey(updated, false, next.apiKey?.trim());
  const imageKey = profileKey(updated, true, next.imageApiKey?.trim());
  updated.apiKeyConfigured = Boolean(chatKey);
  updated.imageApiKeyConfigured = Boolean(imageKey);
  const profiles = rememberProfile(updated);
  writeAtomic(storagePaths().config, JSON.stringify({...updated, providerProfiles: profiles}, null, 2));
  config = updated;
  apiKey = chatKey;
  imageApiKey = imageKey;
  providerProfiles = profiles;
  log("INFO", "Configuration saved");
}

async function accioPids() {
  const imageName = path.basename(config.accioPath || "Accio.exe");
  try {
    const { stdout } = await execFileAsync("tasklist.exe", ["/FI", `IMAGENAME eq ${imageName}`, "/FO", "CSV", "/NH"], {
      windowsHide: true,
    });
    return stdout.split(/\r?\n/).flatMap(line => {
      const fields = /^"([^"]+)","(\d+)"/.exec(line);
      return fields?.[1].toLowerCase() === imageName.toLowerCase() ? [Number(fields[2])] : [];
    });
  } catch {
    return [];
  }
}

async function isAccioRunning() {
  return (await accioPids()).length > 0;
}

// Electron helpers may change between polls. Resolve the oldest live process only
// when the main PID changes, and use its start time to exclude previous sessions.
let knownAccio = null;
async function getAccioProcess() {
  const pids = await accioPids();
  if (knownAccio && pids.includes(knownAccio.pid)) return knownAccio;
  knownAccio = null;
  if (!pids.length) return null;
  try {
    const { stdout } = await execFileAsync("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-Command",
      `Get-Process -Id ${pids.join(",")} -ErrorAction SilentlyContinue | Sort-Object StartTime | Select-Object -First 1 | ForEach-Object { Write-Output $_.Id; Write-Output ([DateTimeOffset]$_.StartTime).ToUnixTimeMilliseconds() }`,
    ], { windowsHide: true, timeout: 5000 });
    const [pid, startedAt] = stdout.trim().split(/\s+/).map(Number);
    if (pids.includes(pid) && startedAt > 0) knownAccio = { pid, startedAt };
  } catch { /* Unknown process age must not verify against a previous launch. */ }
  return knownAccio || { pid: pids[0], startedAt: null };
}

async function stopAccioProcess() {
  const imageName = path.basename(config.accioPath || "Accio.exe");
  if (!(await isAccioRunning())) {
    accioRoutingVerified = false;
    return false;
  }
  try {
    await execFileAsync("taskkill.exe", ["/IM", imageName, "/F", "/T"], { windowsHide: true });
  } catch (error) {
    throw new Error(`Unable to stop Accio Work: ${error.message}`);
  }
  for (let attempt = 0; attempt < 24; attempt += 1) {
    if (!(await isAccioRunning())) {
      accioRoutingVerified = false;
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("Accio Work did not exit in time");
}

function accioSdkLogPath() {
  return path.join(os.homedir(), ".accio", "logs", "sdk.log");
}

function readFileTail(filePath, maxBytes = 2 * 1024 * 1024) {
  const stats = fs.statSync(filePath);
  const length = Math.min(stats.size, maxBytes);
  const buffer = Buffer.alloc(length);
  const descriptor = fs.openSync(filePath, "r");
  try {
    fs.readSync(descriptor, buffer, 0, length, stats.size - length);
  } finally {
    fs.closeSync(descriptor);
  }
  return buffer.toString("utf8");
}

// On first observation read back to the most recent gateway entry. On subsequent
// polls only inspect newly appended records, keeping verification scoped to one run.
let gatewayCursor = null;
function readGatewayStatus(file, session, since, expected) {
  const fd = fs.openSync(file, "r");
  try {
    const stat = fs.fstatSync(fd);
    const key = [file, session, since, expected].join("|");
    const previous = gatewayCursor?.key === key ? gatewayCursor : null;
    const sameFile = previous?.ino === stat.ino && previous.size <= stat.size;
    const floor = sameFile ? previous.offset : 0;
    let end = stat.size;
    let offset;
    let partial = Buffer.alloc(0);
    let status = previous?.status ?? null;
    while (end > floor) {
      const start = Math.max(floor, end - 512 * 1024);
      const bytes = Buffer.alloc(end - start);
      if (fs.readSync(fd, bytes, 0, bytes.length, start) !== bytes.length) return status;
      // Never advance past an incomplete last line, even when it spans blocks.
      const newline = bytes.lastIndexOf(10);
      if (offset === undefined && newline >= 0) offset = start + newline + 1;
      const block = partial.length ? Buffer.concat([bytes, partial]) : bytes;
      const first = block.indexOf(10);
      const split = start === floor ? 0 : first < 0 ? block.length : first + 1;
      const complete = block.subarray(split);
      if (complete.includes("gatewayBaseUrl")) {
        const next = findGatewayStatus(complete.toString("utf8"), since, expected);
        if (next) {
          status = next;
          break;
        }
      }
      partial = block.subarray(0, split);
      end = start;
    }
    gatewayCursor = { key, ino: stat.ino, size: stat.size, offset: offset ?? floor, status };
    return status;
  } finally {
    fs.closeSync(fd);
  }
}

async function verifyAccioGateway(launchedAt) {
  const expectedGateway = `http://127.0.0.1:${config.bridgePort}`;
  const sdkLog = accioSdkLogPath();
  let gatewayVerified = false;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    if (!(await isAccioRunning())) throw new Error("Accio Work exited before model routing could be verified");
    try {
      const text = readFileTail(sdkLog);
      const status = readGatewayStatus(sdkLog, "launch", launchedAt - 1000, expectedGateway);
      if (status && !status.verified) {
        throw new Error(`Accio Work started with the official gateway instead of ${expectedGateway}`);
      }
      if (status?.verified && !gatewayVerified) {
        gatewayVerified = true;
        accioRoutingVerified = true;
        log("INFO", `Accio model routing verified through ${expectedGateway}`);
      }
      const accountStatus = findAlibabaAuthorizationStatus(text, launchedAt - 1000);
      if (gatewayVerified && accountStatus?.connected) {
        alibabaAccountConnected = true;
        log("INFO", "Alibaba.com account connection verified through Accio official authorization");
        return;
      }
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
  }
  if (!gatewayVerified) throw new Error(`Unable to verify Accio model routing through ${expectedGateway}`);
  alibabaAccountConnected = false;
  log("WARN", "Model routing is verified, but Alibaba.com account authorization is not connected yet");
}

async function launchAccioProcess() {
  if (!fs.existsSync(config.accioPath)) throw new Error(`Accio executable not found: ${config.accioPath}`);
  if (config.mode === "custom" && config.autoStartBridge) await startBridge();
  accioRoutingVerified = false;
  alibabaAccountConnected = false;
  const env = { ...process.env };
  if (config.mode === "custom") {
    const gatewayBaseUrl = `http://127.0.0.1:${config.bridgePort}`;
    env.GATEWAY_BASE_URL = gatewayBaseUrl;
    env.ADK_BASE_URL = `${gatewayBaseUrl}/api/adk/llm`;
    env.ADK_MODEL = config.model;
    env.EMBEDDING_BASE_URL = `${gatewayBaseUrl}/api/adk/embedding/embed`;
    env.EMBEDDING_MODEL = config.embeddingModel;
  } else {
    delete env.GATEWAY_BASE_URL;
    delete env.ADK_BASE_URL;
    delete env.ADK_MODEL;
    delete env.EMBEDDING_BASE_URL;
    delete env.EMBEDDING_MODEL;
  }
  const launchedAt = Date.now();
  spawn(config.accioPath, [], { env, detached: true, stdio: "ignore", windowsHide: false }).unref();
  if (config.mode === "custom") {
    try {
      await verifyAccioGateway(launchedAt);
    } catch (error) {
      await stopAccioProcess().catch(() => {});
      log("ERROR", `Accio model routing verification failed: ${error.message}`);
      throw new Error(`${error.message}. Accio was stopped to prevent official model usage.`);
    }
  }
}

async function launchOrRestartAccio() {
  const restarting = await isAccioRunning();
  if (restarting) await stopAccioProcess();
  await launchAccioProcess();
  const message = `Accio Work ${restarting ? "restarted" : "launched"} in ${config.mode} mode`;
  log("INFO", message);
  return message;
}

async function runtimeStatus() {
  const accio = await getAccioProcess();
  const accioRunning = Boolean(accio);
  const bridgeRunning = Boolean(bridgeServer?.listening && bridgeServer.address()?.port === Number(config.bridgePort));
  if (!accioRunning) {
    gatewayCursor = null;
    accioRoutingVerified = false;
    alibabaAccountConnected = false;
  } else if (config.mode === "custom") {
    try {
      const sdkLog = readFileTail(accioSdkLogPath());
      const status = accio.startedAt && readGatewayStatus(
        accioSdkLogPath(),
        accio.pid,
        accio.startedAt,
        `http://127.0.0.1:${config.bridgePort}`,
      );
      accioRoutingVerified = bridgeRunning && Boolean(status?.verified);
      alibabaAccountConnected = Boolean(findAlibabaAuthorizationStatus(sdkLog)?.connected);
    } catch {
      accioRoutingVerified = false;
      alibabaAccountConnected = false;
    }
  } else {
    accioRoutingVerified = false;
    alibabaAccountConnected = false;
  }
  return {
    bridgeRunning,
    accioRunning,
    accioRoutingVerified,
    alibabaAccountConnected,
  };
}

function jsonResponse(res, status, value) {
  const body = Buffer.from(JSON.stringify(value));
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": body.length,
    "access-control-allow-origin": "*",
  });
  res.end(body);
}

function keepSseResponseOpen(res) {
  openSseResponse(res, 200);
  res.write(": accio-switch connected\n\n");
  const heartbeat = setInterval(() => {
    if (!res.destroyed && !res.writableEnded) res.write(": accio-switch heartbeat\n\n");
  }, SSE_HEARTBEAT_INTERVAL_MS);
  heartbeat.unref?.();
  const stop = () => {
    clearInterval(heartbeat);
    res.off("close", stop);
  };
  res.once("close", stop);
  return stop;
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error("Request body exceeds 64 MB");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function modelList() {
  const configuredModels = Array.isArray(config.cachedModels) && config.cachedModels.length
    ? config.cachedModels
    : [{ id: config.model, displayName: config.model }];
  const models = configuredModels
    .map((model) => (typeof model === "string" ? { id: model, displayName: model } : model))
    .filter((model) => model?.id);

  return [{
    provider: "accio-switch",
    providerDisplayName: "Accio Switch",
    modelList: models.map((model) => ({
      modelCode: model.id,
      modelName: model.id,
      modelDisplayName: model.displayName || model.id,
      modelDesc: model.ownedBy ? `${model.id} via ${model.ownedBy}` : `${model.id} via ${config.provider}`,
      visible: true,
      isDefault: model.id === config.model,
      freeUse: true,
      multimodal: true,
      contextWindow: contextForModel(model, config.contextOverrides, config.baseUrl),
      reasoningEfforts: ["low", "medium", "high"],
      defaultReasoningEffort: "medium",
    })),
  }];
}

function normalizedBaseUrl(value = "") {
  return String(value || "").trim().replace(/\/+$/, "");
}

async function fetchProviderModels({upgrade = false} = {}) {
  if (!apiKey) throw new Error("Configure an API key first");
  if (!config.baseUrl) throw new Error("Configure a Base URL first");
  const started = Date.now();
  const response = await fetch(`${normalizedBaseUrl(config.baseUrl)}/models`, {
    headers: { authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(upgrade ? 3500 : 20000),
    redirect: upgrade ? "error" : "follow",
  });
  const text = await response.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error(`Model list response parse failed: ${text.slice(0, 240)}`);
  }
  if (!response.ok) {
    throw new Error(`Model list HTTP ${response.status}: ${payload?.error?.message || payload?.message || text.slice(0, 240)}`);
  }
  const rawModels = Array.isArray(payload?.data) ? payload.data : [];
  const seen = new Set();
  const models = rawModels
    .map((item) => ({
      id: item?.id || item?.model || item?.name,
      contextWindow: providerContextWindow(item),
      displayName: item?.id || item?.model || item?.name,
      ownedBy: item?.owned_by || item?.ownedBy || item?.provider || "",
    }))
    .filter((model) => model.id && !seen.has(model.id) && seen.add(model.id))
    .sort((a, b) => a.id.localeCompare(b.id));
  if (!models.length) throw new Error("Model list endpoint returned no models");
  if (upgrade) {
    // Migrate only known local model entries. Don't switch the selected model or overwrite its key.
    const capacities = new Map(models.map(m => [m.id, m.contextWindow]));
    if (!capacities.get(config.model)) return;
    config.cachedModels = config.cachedModels.map(item => {
      const model = typeof item === "string" ? {id:item, displayName:item} : item;
      return {...model, contextWindow: capacities.get(model.id) ?? model.contextWindow ?? null};
    });
    saveConfig({});
    log("INFO", "Updated context windows from the local model catalog");
    return;
  }
  const selectedExists = models.some((model) => model.id === config.model);
  config.cachedModels = models;
  config.modelsLastFetchedAt = new Date().toISOString();
  if (!config.model || !selectedExists) config.model = models[0].id;
  saveConfig({});
  log("INFO", `Fetched ${models.length} upstream model(s) in ${Date.now() - started} ms`);
  return {
    models,
    selectedModel: config.model,
    fetchedAt: config.modelsLastFetchedAt,
  };
}

function looksLikeApiKey(value = "") {
  return /^sk-[A-Za-z0-9_-]{16,}/.test(String(value).trim());
}

function imageModelValue() {
  const model = String(config.imageModel || "").trim();
  if (looksLikeApiKey(model)) {
    throw new Error("Image model looks like an API key. Put the key in API key, and choose a real image model name.");
  }
  if (!model) {
    throw new Error("Image model is not configured. Choose an image-capable model; chat models are not reused automatically.");
  }
  return model;
}

async function fetchImageProviderModels() {
  const key = config.imageReuseChatKey ? apiKey : imageApiKey;
  if (!key) throw new Error("Configure an image API key first");
  const baseUrl = normalizedBaseUrl(config.imageBaseUrl || config.baseUrl);
  if (!baseUrl) throw new Error("Configure an image Base URL first");
  const started = Date.now();
  const response = await fetch(`${baseUrl}/models`, {
    headers: { authorization: `Bearer ${key}` },
  });
  const text = await response.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error(`Image model list response parse failed: ${text.slice(0, 240)}`);
  }
  if (!response.ok) {
    throw new Error(`Image model list HTTP ${response.status}: ${payload?.error?.message || payload?.message || text.slice(0, 240)}`);
  }
  const rawModels = Array.isArray(payload?.data) ? payload.data : [];
  const seen = new Set();
  const models = rawModels
    .map((item) => ({
      id: item?.id || item?.model || item?.name,
      displayName: item?.id || item?.model || item?.name,
      ownedBy: item?.owned_by || item?.ownedBy || item?.provider || "",
    }))
    .filter((model) => model.id && !seen.has(model.id) && seen.add(model.id))
    .sort((a, b) => a.id.localeCompare(b.id));
  if (!models.length) throw new Error("Image model list endpoint returned no models");
  const selected = (() => {
    try {
      return imageModelValue();
    } catch {
      return "";
    }
  })();
  const selectedExists = models.some((model) => model.id === selected);
  config.cachedImageModels = models;
  config.imageModelsLastFetchedAt = new Date().toISOString();
  if (!selected || !selectedExists) config.imageModel = models[0].id;
  saveConfig({});
  log("INFO", `Fetched ${models.length} upstream image model(s) in ${Date.now() - started} ms`);
  return {
    models,
    selectedModel: config.imageModel,
    fetchedAt: config.imageModelsLastFetchedAt,
  };
}

async function requestProvider(providerRequest, { timeoutMs = 0, baseUrl = config.baseUrl, key = apiKey } = {}) {
  const requestBody = JSON.stringify(providerRequest);
  const url = `${normalizedBaseUrl(baseUrl)}/chat/completions`;
  const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : 0;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const remainingMs = deadline ? deadline - Date.now() : 0;
    if (deadline && remainingMs <= 0) {
      throw new Error(`Provider request timed out after ${Math.round(timeoutMs / 1000)} seconds`);
    }
    const controller = deadline ? new AbortController() : null;
    const timeout = controller ? setTimeout(() => controller.abort(), remainingMs) : null;
    let response;
    let responseText;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: requestBody,
        signal: controller?.signal,
      });
      responseText = await response.text();
    } catch (error) {
      if (controller?.signal.aborted) {
        throw new Error(`Provider request timed out after ${Math.round(timeoutMs / 1000)} seconds`);
      }
      throw error;
    } finally {
      if (timeout) clearTimeout(timeout);
    }
    const contentType = response.headers.get("content-type") || "";
    if (!response.ok) {
      const title = responseText.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1]?.trim();
      const cloudflareCode = responseText.match(/(?:Error|error code:?)\s*(5\d\d)/i)?.[1];
      const upstreamError = responseText.match(/"type"\s*:\s*"upstream_error"/i);
      const upstreamStatus = responseText.match(/"message"\s*:\s*"(5\d\d)"/i)?.[1];
      const providerError = parseProviderErrorMessage(responseText);
      const detail = providerError || title || (cloudflareCode ? `Cloudflare error ${cloudflareCode}` : responseText.slice(0, 240));
      const transient = (response.status >= 500 && response.status <= 599)
        || (response.status === 429 && upstreamError && upstreamStatus);
      const shouldRetrySameRequest = transient && attempt === 1 && response.status !== 504 && requestBody.length <= 120000;
      if (shouldRetrySameRequest) {
        log("WARN", `Provider HTTP ${response.status}${upstreamStatus ? ` upstream ${upstreamStatus}` : ""}; retrying custom endpoint once (${requestBody.length} request chars)`);
        await new Promise((resolve) => setTimeout(resolve, 1200));
        continue;
      }
      throw new Error(`Provider HTTP ${response.status}: ${detail}`);
    }
    try {
      return parseProviderBody(responseText, contentType);
    } catch (error) {
      const looksHtml = /^\s*(?:<!doctype|<html)/i.test(responseText);
      const title = responseText.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1]?.trim();
      throw new Error(
        looksHtml
          ? `Provider returned HTML instead of JSON${title ? `: ${title}` : ""}`
          : `Provider response parse failed: ${error.message}; body=${responseText.slice(0, 240)}`,
      );
    }
  }
  throw new Error("Provider request failed after retry");
}

function parseProviderErrorMessage(responseText = "") {
  try {
    const payload = JSON.parse(responseText);
    return payload?.error?.message || payload?.message || payload?.errorMessage || "";
  } catch {
    return "";
  }
}

function summarizeToolResults(messages = []) {
  const nameById = new Map();
  for (const message of messages) {
    for (const call of message.tool_calls || []) {
      if (call.id) nameById.set(call.id, call.function?.name || "tool");
    }
  }
  const toolMessages = messages.filter((message) => message.role === "tool");
  if (!toolMessages.length) return "";
  const totalChars = toolMessages.reduce((sum, message) => sum + String(message.content || "").length, 0);
  const longest = toolMessages.reduce((best, message) => {
    const length = String(message.content || "").length;
    return length > best.length
      ? { id: message.tool_call_id || "", name: nameById.get(message.tool_call_id) || "tool", length }
      : best;
  }, { id: "", name: "tool", length: 0 });
  return `, toolResults=${toolMessages.length}, toolResultChars=${totalChars}, longestToolResult=${longest.name}:${longest.length}`;
}

function valueLength(value) {
  if (value === undefined || value === null) return 0;
  return typeof value === "string" ? value.length : JSON.stringify(value).length;
}

function summarizeAccioToolInputs(input = {}) {
  const records = [];
  for (const [index, item] of (input.contents || input.messages || []).entries()) {
    const itemKeys = Object.keys(item || {}).join("|") || "none";
    const flatToolId = item?.toolCallId || item?.tool_call_id || item?.callId || item?.call_id;
    if (item?.role === "tool" || flatToolId) {
      records.push({
        kind: "flat",
        index: index + 1,
        name: item.name || "tool",
        keys: itemKeys,
        contentChars: valueLength(item.content),
        responseChars: valueLength(item.response),
        dataChars: valueLength(item.data),
      });
    }
    for (const [partIndex, part] of (item?.parts || []).entries()) {
      const response = part.functionResponse || part.function_response;
      if (!response) continue;
      records.push({
        kind: "part",
        index: index + 1,
        part: partIndex + 1,
        name: response.name || "tool",
        keys: itemKeys,
        contentChars: valueLength(response.content),
        responseChars: valueLength(response.response ?? response.responseJson ?? response.response_json),
        dataChars: valueLength(response.data),
      });
    }
  }
  if (!records.length) return "";
  const totalChars = records.reduce((sum, record) => (
    sum + record.contentChars + record.responseChars + record.dataChars
  ), 0);
  const longest = records.reduce((best, record) => {
    const length = Math.max(record.contentChars, record.responseChars, record.dataChars);
    return length > best.length ? { name: record.name, kind: record.kind, length } : best;
  }, { name: "tool", kind: "flat", length: 0 });
  const shapes = records
    .slice(0, 4)
    .map((record) => `${record.kind}:${record.name}:content=${record.contentChars}:response=${record.responseChars}:data=${record.dataChars}:keys=${record.keys}`)
    .join("; ");
  return `Accio input tool payloads: count=${records.length}, totalValueChars=${totalChars}, longest=${longest.kind}:${longest.name}:${longest.length}, shapes=${shapes}`;
}

function isDeepSeek(model) {
  return /^(?:deepseek\/)?deepseek-(?:v[\d.]+-)?(?:flash|pro)$/i.test(model);
}

function directDeepSeek(request, baseUrl) {
  return isDeepSeek(request.model) && /^https:\/\/api\.deepseek\.com(?:\/v1)?\/?$/i.test(baseUrl.trim());
}

function providerRequestForLevel(input, level, route = config) {
  const request = accioToOpenAI(input, route.model, { ...level.options, maxOutputTokens: undefined, cachedModels: route.cachedModels });
  const summary = isCompaction(input, request.messages);
  // Reasoning and visible output share the same budget. Compress history independently.
  if (level.options.maxOutputTokens && !isDeepSeek(request.model)) {
    request.max_tokens = Math.min(request.max_tokens, level.options.maxOutputTokens);
  }
  if (summary) {
    applySummaryBudget(request, route.summaryMaxTokens);
    if (directDeepSeek(request, route.baseUrl)) request.thinking = { type: "disabled" };
  }
  return {
    level,
    summary,
    request,
    chars: JSON.stringify(request).length,
  };
}

function buildSizedProviderRequest(input, startIndex = 0, route = config) {
  let previous = null;
  for (let index = startIndex; index < PROVIDER_REQUEST_LIMITS.length; index += 1) {
    const level = PROVIDER_REQUEST_LIMITS[index];
    const candidate = providerRequestForLevel(input, level, route);
    if (previous) {
      log("WARN", `LLM request compacted from ${previous.chars} to ${candidate.chars} chars (${candidate.level.label})`);
    }
    if (candidate.chars <= level.maxRequestChars || index === PROVIDER_REQUEST_LIMITS.length - 1) {
      return { ...candidate, index };
    }
    previous = candidate;
  }
  return { ...providerRequestForLevel(input, PROVIDER_REQUEST_LIMITS.at(-1), route), index: PROVIDER_REQUEST_LIMITS.length - 1 };
}

function isLikelyProviderTimeout(error) {
  const message = String(error?.message || error);
  return /Provider HTTP (?:504|524|522|502|503)|Gateway Time-out|timeout|timed out/i.test(message);
}

async function callCustomLLM(input) {
  if (!apiKey) throw new Error("API key is not configured");
  const started = Date.now();
  const accioToolSummary = summarizeAccioToolInputs(input);
  if (accioToolSummary) log("INFO", accioToolSummary);
  const route = config;
  const destination = { baseUrl: route.baseUrl, key: apiKey };
  let sizedRequest = buildSizedProviderRequest(input, 0, route);
  let providerRequest = sizedRequest.request;
  if (!providerRequest.messages.length) throw new Error("No chat messages or supported classification input");
  let requestChars = sizedRequest.chars;
  const selectedModel = providerRequest.model;
  if (selectedModel !== config.model) {
    log("INFO", `Accio selected ${selectedModel}; Switch default is ${config.model}`);
  }
  log("INFO", `LLM request: model=${selectedModel}, messages=${providerRequest.messages.length}, tools=${providerRequest.tools?.length || 0}, requestChars=${requestChars}, max_tokens=${providerRequest.max_tokens}${summarizeToolResults(providerRequest.messages)}`);
  let payload;
  try {
    payload = await requestProvider(providerRequest, destination);
  } catch (error) {
    if (!isLikelyProviderTimeout(error) || sizedRequest.index >= PROVIDER_REQUEST_LIMITS.length - 1) throw error;
    const fallbackRequest = buildSizedProviderRequest(input, sizedRequest.index + 1, route);
    providerRequest = fallbackRequest.request;
    requestChars = fallbackRequest.chars;
    sizedRequest = fallbackRequest;
    log("WARN", `Provider timed out; retrying with ${sizedRequest.level.label} request (${requestChars} chars, max_tokens=${providerRequest.max_tokens})`);
    payload = await requestProvider(providerRequest, destination);
  }
  let converted;
  try {
    converted = openAIToAccio(payload, selectedModel);
  } catch (error) {
    if (error.code !== "EMPTY_COMPLETION" || !isDeepSeek(selectedModel) || providerRequest.thinking) throw error;
    const retry = { ...providerRequest };
    if (directDeepSeek(retry, destination.baseUrl)) retry.thinking = { type: "disabled" };
    else retry.messages = [{role:"system", content:"Give a concise final response within the available output budget."}, ...retry.messages];
    log("WARN", `Empty completion, retrying once (max_tokens=${retry.max_tokens}, thinking=${retry.thinking?.type || "gateway default"})`);
    converted = openAIToAccio(await requestProvider(retry, destination), selectedModel);
  }
  if (sizedRequest.summary) {
    const cut = finishSummary(converted, providerRequest.max_tokens);
    log("INFO", `Compaction summary: limit=${providerRequest.max_tokens}, tokens=${converted.usageMetadata.candidatesTokenCount}, chars=${converted.content.parts[0].text.length}, shortened=${cut}`);
    return converted;
  }
  const invalidCalls = findInvalidToolCalls(converted, providerRequest.tools);
  if (invalidCalls.length) {
    const invalid = invalidCalls[0];
    const repairRequest = buildToolRepairRequest(providerRequest, invalid);
    if (!repairRequest) throw new Error(`Cannot repair unknown tool call: ${invalid.name}`);
    log("WARN", `Repairing ${invalid.name} tool call; missing arguments: ${invalid.missing.join(", ")}`);
    payload = await requestProvider(repairRequest, destination);
    converted = openAIToAccio(payload, selectedModel);
    const repairedCalls = converted.content.parts.filter((part) => part.functionCall?.name === invalid.name);
    const remainingInvalid = findInvalidToolCalls(converted, repairRequest.tools);
    if (!repairedCalls.length || remainingInvalid.length) {
      throw new Error(`Provider could not produce valid arguments for ${invalid.name}`);
    }
  }
  const textLength = converted.content.parts.reduce((sum, part) => sum + (part.text?.length || 0), 0);
  const toolCalls = converted.content.parts.filter((part) => part.functionCall);
  const toolSummary = toolCalls.map((part) => {
    let args = {};
    try {
      args = JSON.parse(part.functionCall.argsJson || "{}");
    } catch {}
    const keys = Object.keys(args);
    return `${part.functionCall.name}(${keys.join(",") || "no args"})`;
  }).join(", ");
  log("INFO", `${selectedModel} completed through ${route.provider} in ${Date.now() - started} ms (${textLength} text chars, ${toolCalls.length} tool calls, finish=${converted.finishReason}${toolSummary ? `: ${toolSummary}` : ""})`);
  return converted;
}

function imageCredentials() {
  return {
    baseUrl: normalizedBaseUrl(config.imageBaseUrl || config.baseUrl),
    model: imageModelValue(),
    key: config.imageReuseChatKey ? apiKey : imageApiKey,
  };
}

function compareVersions(a = "", b = "") {
  const left = String(a).replace(/^v/i, "").split(/[.-]/).map((part) => Number.parseInt(part, 10) || 0);
  const right = String(b).replace(/^v/i, "").split(/[.-]/).map((part) => Number.parseInt(part, 10) || 0);
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    if ((left[index] || 0) > (right[index] || 0)) return 1;
    if ((left[index] || 0) < (right[index] || 0)) return -1;
  }
  return 0;
}

async function checkForUpdate(feedUrl = config.updateFeedUrl) {
  if (!feedUrl) throw new Error("Configure an update feed URL first");
  const response = await fetch(`${feedUrl}${feedUrl.includes("?") ? "&" : "?"}t=${Date.now()}`, {
    headers: { accept: "application/json" },
  });
  const text = await response.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error(`Update feed parse failed: ${text.slice(0, 240)}`);
  }
  if (!response.ok) throw new Error(`Update feed HTTP ${response.status}: ${payload?.message || text.slice(0, 240)}`);
  if (!payload?.version || !payload?.url) throw new Error("Update feed must include version and url");
  const hasUpdate = compareVersions(payload.version, packageInfo.version) > 0;
  const belowMinimum = payload.minVersion ? compareVersions(packageInfo.version, payload.minVersion) < 0 : false;
  return {
    currentVersion: packageInfo.version,
    hasUpdate,
    mandatory: Boolean(payload.mandatory || belowMinimum),
    version: payload.version,
    channel: payload.channel || "stable",
    url: payload.url,
    sha256: payload.sha256 || "",
    notes: payload.notes || payload.changelog || "",
    minVersion: payload.minVersion || "",
  };
}

async function downloadUpdate(feedUrl = config.updateFeedUrl) {
  const update = await checkForUpdate(feedUrl);
  if (!update.hasUpdate) return { ...update, downloaded: false };
  const response = await fetch(update.url);
  if (!response.ok) throw new Error(`Update download HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  if (update.sha256 && sha256.toLowerCase() !== update.sha256.toLowerCase()) {
    throw new Error(`Update checksum mismatch: expected ${update.sha256}, got ${sha256}`);
  }
  const updatesDir = storagePaths().updates;
  fs.mkdirSync(updatesDir, { recursive: true });
  const fileName = path.basename(new URL(update.url).pathname) || `Accio-Switch-${update.version}.exe`;
  const filePath = path.join(updatesDir, fileName);
  fs.writeFileSync(filePath, bytes);
  log("INFO", `Downloaded update ${update.version} to ${filePath}`);
  return {
    ...update,
    downloaded: true,
    filePath,
    sha256,
    size: bytes.length,
  };
}

function launchDownloadedUpdate(filePath) {
  const updatesDir = path.resolve(storagePaths().updates);
  const resolved = path.resolve(filePath || "");
  if (!resolved.startsWith(updatesDir + path.sep)) throw new Error("Update file is outside the updates directory");
  if (!fs.existsSync(resolved)) throw new Error(`Update file not found: ${resolved}`);
  spawn(resolved, [], { detached: true, stdio: "ignore", windowsHide: false }).unref();
  log("INFO", `Launching downloaded update: ${path.basename(resolved)}`);
  setTimeout(() => app.quit(), 500);
  return { launched: true };
}

async function fetchImageAsBase64(url, authorization) {
  const response = await fetch(url, {
    headers: authorization ? { authorization } : {},
  });
  if (!response.ok) throw new Error(`Image download failed with HTTP ${response.status}`);
  const contentType = response.headers.get("content-type") || "image/png";
  const bytes = Buffer.from(await response.arrayBuffer());
  return { data: bytes.toString("base64"), mimeType: contentType.split(";")[0] };
}

function dataUrlImage(value) {
  if (typeof value !== "string") return null;
  const match = value.match(/^data:([^;,]+);base64,(.+)$/s);
  return match ? { mimeType: match[1], data: match[2] } : null;
}

async function imageFromProviderPayload(payload, authorization) {
  const candidates = [
    ...(Array.isArray(payload?.data) ? payload.data : []),
    ...(Array.isArray(payload?.output) ? payload.output : []),
    ...(Array.isArray(payload?.choices) ? payload.choices : []),
  ];
  for (const item of candidates) {
    const message = item?.message || item;
    const content = Array.isArray(message?.content) ? message.content : [];
    const values = [
      item?.b64_json,
      item?.base64,
      item?.result,
      item?.image,
      item?.url,
      message?.image,
      message?.images?.[0]?.image_url?.url,
      message?.images?.[0]?.url,
      ...content.flatMap((part) => [
        part?.image_url?.url,
        part?.image_url,
        part?.inline_data?.data,
        part?.inlineData?.data,
        part?.data,
      ]),
    ].filter(Boolean);
    for (const value of values) {
      const parsed = dataUrlImage(value);
      if (parsed) return parsed;
      if (typeof value === "string" && /^https?:\/\//i.test(value)) {
        return fetchImageAsBase64(value, authorization);
      }
      if (typeof value === "string" && value.length > 256) {
        return {
          data: value,
          mimeType: item?.mime_type || item?.mimeType
            || content.find((part) => part?.inline_data || part?.inlineData)?.inline_data?.mime_type
            || content.find((part) => part?.inlineData)?.inlineData?.mimeType
            || "image/png",
        };
      }
    }
  }
  throw new Error(`Image provider returned no image data: ${JSON.stringify(payload).slice(0, 500)}`);
}

async function callChatImage(input, credentials) {
  const request = accioToOpenAI(input, credentials.model);
  request.model = credentials.model;
  request.modalities = ["text", "image"];
  request.generation_config = generationConfigFromInputSafe(input);
  delete request.tools;
  delete request.tool_choice;
  const authorization = `Bearer ${credentials.key}`;
  const response = await fetch(`${credentials.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization },
    body: JSON.stringify(request),
  });
  const text = await response.text();
  let payload;
  try {
    payload = parseProviderBody(text, response.headers.get("content-type") || "");
  } catch {
    throw new Error(`Image provider response parse failed: ${text.slice(0, 500)}`);
  }
  if (!response.ok) throw new Error(`Image provider HTTP ${response.status}: ${JSON.stringify(payload).slice(0, 500)}`);
  const image = await imageFromProviderPayload(payload, authorization);
  return imageFrame({ ...image, model: credentials.model });
}

function generationConfigFromInputSafe(input) {
  const direct = input.generationConfig || input.generation_config;
  if (direct) return direct;
  try {
    return JSON.parse(input.properties?.generationConfig || input.properties?.generation_config || "{}");
  } catch {
    return {};
  }
}

async function resolveImageInput(image, authorization) {
  if (image.data) return Buffer.from(image.data, "base64");
  const response = await fetch(image.url, { headers: authorization ? { authorization } : {} });
  if (!response.ok) throw new Error(`Reference image download failed with HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

async function callOpenAIImages(input, credentials) {
  const imageRequest = extractImageRequest(input);
  const authorization = `Bearer ${credentials.key}`;
  const isEdit = imageRequest.images.length > 0;
  let response;
  if (isEdit) {
    const form = new FormData();
    form.set("model", credentials.model);
    form.set("prompt", imageRequest.prompt);
    form.set("size", imageSizeForOpenAI(imageRequest.aspectRatio));
    for (const [index, image] of imageRequest.images.entries()) {
      const bytes = await resolveImageInput(image, authorization);
      form.append("image", new Blob([bytes], { type: image.mimeType }), `reference-${index}.png`);
    }
    response = await fetch(`${credentials.baseUrl}/images/edits`, {
      method: "POST",
      headers: { authorization },
      body: form,
    });
  } else {
    response = await fetch(`${credentials.baseUrl}/images/generations`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization },
      body: JSON.stringify({
        model: credentials.model,
        prompt: imageRequest.prompt,
        n: 1,
        size: imageSizeForOpenAI(imageRequest.aspectRatio),
      }),
    });
  }
  const text = await response.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error(`Image provider response parse failed: ${text.slice(0, 500)}`);
  }
  if (!response.ok) throw new Error(`Image provider HTTP ${response.status}: ${JSON.stringify(payload).slice(0, 500)}`);
  const image = await imageFromProviderPayload(payload, authorization);
  return imageFrame({ ...image, model: credentials.model });
}

async function callCustomImage(input) {
  if (!config.imageEnabled) throw new Error("Image routing is not configured in Accio Switch");
  const credentials = imageCredentials();
  if (!credentials.key) throw new Error("Image API key is not configured");
  if (!credentials.model) throw new Error("Image model is not configured");
  const started = Date.now();
  log("INFO", `Image request: model=${looksLikeApiKey(credentials.model) ? "sk-[redacted]" : credentials.model}, protocol=${config.imageProtocol}`);
  const result = config.imageProtocol === "openai-images"
    ? await callOpenAIImages(input, credentials)
    : await callChatImage(input, credentials);
  log("INFO", `${credentials.model} image completed in ${Date.now() - started} ms through custom provider`);
  return result;
}

async function callCustomEmbedding(input) {
  if (!apiKey) throw new Error("Custom embedding route requires the configured API key");
  const model = String(config.embeddingModel || "text-embedding-3-small").trim();
  const response = await fetch(`${normalizedBaseUrl(config.baseUrl)}/embeddings`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      input: input?.input,
      model,
    }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`Embedding provider HTTP ${response.status}: ${text.slice(0, 500)}`);
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error(`Embedding provider response parse failed: ${text.slice(0, 500)}`);
  }
  if (!Array.isArray(payload?.data) || !payload.data.length) {
    throw new Error("Embedding provider returned no vectors");
  }
  log("INFO", `Embedding request completed through custom provider using ${model}`);
  return payload;
}

async function proxyOfficial(req, res, body) {
  const target = `${config.officialGateway.replace(/\/$/, "")}${req.url}`;
  const headers = { ...req.headers };
  delete headers.host;
  delete headers["content-length"];
  const response = await fetch(target, {
    method: req.method,
    headers,
    body: ["GET", "HEAD"].includes(req.method) ? undefined : body,
    duplex: "half",
  });
  const responseHeaders = {};
  response.headers.forEach((value, key) => {
    if (!["content-length", "content-encoding"].includes(key.toLowerCase())) responseHeaders[key] = value;
  });
  res.writeHead(response.status, responseHeaders);
  if (response.body) Readable.fromWeb(response.body).pipe(res);
  else res.end();
}

async function handleBridge(req, res) {
  if (req.method === "OPTIONS") return jsonResponse(res, 204, {});
  if (req.url === "/health") return jsonResponse(res, 200, { ok: true, model: config.model, provider: config.provider });
  if (req.url.split("?")[0] === "/api/llm/config/v2") return jsonResponse(res, 200, modelList());
  const body = await readBody(req);
  const encoding = req.headers["content-encoding"];
  if (config.mode === "custom" && req.method === "POST" && req.url.split("?")[0] === "/api/tool/rlab/call") {
    const decoded = await decodeAccioBody(body, encoding);
    if (isModelRoutingRequest(req.url, req.method, decoded)) {
      log("INFO", `Forced Accio automatic model routing to ${config.model}`);
      return jsonResponse(res, 200, forcedModelRoutingResponse(config.model));
    }
  }
  if (config.mode === "custom" && req.url.split("?")[0] === "/api/adk/embedding/embed" && req.method === "POST") {
    try {
      return jsonResponse(res, 200, await callCustomEmbedding(await readAccioJson(body, encoding)));
    } catch (error) {
      log("ERROR", `Custom embedding failed: ${error.message}`);
      return jsonResponse(res, 502, { error: { message: error.message, type: "embedding_error" } });
    }
  }
  if (req.url.startsWith("/api/adk/llm") && req.method === "POST") {
    const stopKeepAlive = keepSseResponseOpen(res);
    try {
      const input = await readAccioJson(body, encoding);
      if (isImageOutputRequest(input)) {
        const frame = await callCustomImage(input);
        stopKeepAlive();
        return sseResponse(res, 200, [frame]);
      }
      const frame = await callCustomLLM(input);
      stopKeepAlive();
      return sseResponse(res, 200, [frame]);
    } catch (error) {
      stopKeepAlive();
      log("ERROR", `Custom LLM failed: ${error.message}`);
      return sseResponse(res, 502, [{
        errorCode: "502",
        errorMessage: error.message,
        turnComplete: true,
        partial: false,
      }]);
    }
  }
  await proxyOfficial(req, res, body);
}

async function startBridge() {
  if (bridgeServer) return config.bridgePort;
  const preferredPort = Number(config.bridgePort);
  if (!Number.isInteger(preferredPort) || preferredPort < 1 || preferredPort > 65535) {
    throw new Error(`Invalid bridge port: ${config.bridgePort}`);
  }
  for (let offset = 0; offset < BRIDGE_PORT_SEARCH_LIMIT && preferredPort + offset <= 65535; offset += 1) {
    const port = preferredPort + offset;
    const server = http.createServer((req, res) => {
      handleBridge(req, res).catch((error) => {
        log("ERROR", error.message);
        if (!res.headersSent) jsonResponse(res, 502, { error_message: error.message });
        else res.end();
      });
    });
    try {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", resolve);
      });
    } catch (error) {
      if (error.code === "EADDRINUSE") {
        log("WARN", `Bridge port ${port} is already in use; trying ${port + 1}`);
        continue;
      }
      throw error;
    }
    bridgeServer = server;
    if (port !== preferredPort) {
      config.bridgePort = port;
      saveConfig({ bridgePort: port });
      log("WARN", `Bridge port ${preferredPort} was occupied; switched to ${port}`);
    }
    log("INFO", `Bridge listening on http://127.0.0.1:${port}`);
    return port;
  }
  throw new Error(
    `Bridge ports ${preferredPort}-${Math.min(preferredPort + BRIDGE_PORT_SEARCH_LIMIT - 1, 65535)} are already in use`,
  );
}

async function stopBridge() {
  if (!bridgeServer) return;
  const server = bridgeServer;
  bridgeServer = null;
  await new Promise((resolve) => server.close(resolve));
  log("INFO", "Bridge stopped");
}

function registerIpc() {
  ipcMain.handle("accio-switch:get_snapshot", async () => {
    const status = await runtimeStatus();
    return {
      profiles: providerProfiles,
      config: {
        ...config,
        apiKey: "",
        imageApiKey: "",
        apiKeyConfigured: Boolean(apiKey),
        imageApiKeyConfigured: Boolean(imageApiKey),
      },
      ...status,
      appVersion: packageInfo.version,
      logs,
    };
  });
  ipcMain.handle("accio-switch:get_runtime_status", runtimeStatus);
  ipcMain.handle("accio-switch:save_config", (_event, { config: next }) => {
    saveConfig(next);
    return { ok: true, profiles: providerProfiles, apiKeyConfigured: !!apiKey, imageApiKeyConfigured: !!imageApiKey };
  });
  ipcMain.handle("accio-switch:start_bridge", async () => {
    const bridgePort = await startBridge();
    return { running: true, bridgePort };
  });
  ipcMain.handle("accio-switch:stop_bridge", async () => {
    await stopBridge();
    return { running: false };
  });
  ipcMain.handle("accio-switch:test_endpoint", async () => {
    if (!apiKey) throw new Error("Configure an API key first");
    const started = Date.now();
    try {
      const payload = await requestProvider({
        model: config.model,
        messages: [{ role: "user", content: "Reply with OK." }],
        stream: false,
        temperature: 0,
        max_tokens: 64,
        ...(directDeepSeek(config, config.baseUrl) ? {thinking:{type:"disabled"}} : {}),
      }, { timeoutMs: ENDPOINT_TEST_TIMEOUT_MS });
      openAIToAccio(payload, config.model);
      const result = {
        ok: true,
        latencyMs: Date.now() - started,
        modelFound: payload?.model ? String(payload.model).includes(config.model) : true,
        message: "Chat endpoint reachable",
      };
      log("INFO", `Endpoint test: ${result.message}`);
      return result;
    } catch (error) {
      log("ERROR", `Endpoint test failed: ${error.message}`);
      throw error;
    }
  });
  ipcMain.handle("accio-switch:fetch_models", async () => fetchProviderModels());
  ipcMain.handle("accio-switch:fetch_image_models", async () => fetchImageProviderModels());
  ipcMain.handle("accio-switch:check_update", async (_event, { feedUrl } = {}) => checkForUpdate(feedUrl || config.updateFeedUrl));
  ipcMain.handle("accio-switch:download_update", async (_event, { feedUrl } = {}) => downloadUpdate(feedUrl || config.updateFeedUrl));
  ipcMain.handle("accio-switch:open_update_file", async (_event, { filePath } = {}) => {
    if (!filePath) throw new Error("No update file path provided");
    await shell.showItemInFolder(filePath);
    return { ok: true };
  });
  ipcMain.handle("accio-switch:install_update", async (_event, { filePath } = {}) => launchDownloadedUpdate(filePath));
  ipcMain.handle("accio-switch:test_image_endpoint", async () => {
    const credentials = imageCredentials();
    if (!credentials.key) throw new Error("Configure an image API key first");
    const started = Date.now();
    const response = await fetch(`${credentials.baseUrl}/models`, {
      headers: { authorization: `Bearer ${credentials.key}` },
    });
    const text = await response.text();
    let payload = null;
    try {
      payload = JSON.parse(text);
    } catch {}
    const models = Array.isArray(payload?.data) ? payload.data.map((item) => item?.id || item?.model || item?.name).filter(Boolean) : [];
    const modelFound = models.length ? models.includes(credentials.model) : text.includes(credentials.model);
    const result = {
      ok: response.ok,
      latencyMs: Date.now() - started,
      modelFound,
      models,
      message: response.ok && modelFound
        ? "Image endpoint reachable"
        : response.ok
          ? `Image endpoint reachable, but model '${credentials.model}' was not found`
          : `Image endpoint returned HTTP ${response.status}: ${payload?.error?.message || payload?.message || text.slice(0, 240)}`,
    };
    result.ok = result.ok && result.modelFound;
    log(result.ok ? "INFO" : "ERROR", `Image endpoint test: ${result.message}`);
    return result;
  });
  ipcMain.handle("accio-switch:launch_accio", async () => {
    const message = await launchOrRestartAccio();
    return { launched: true, accioRunning: true, accioRoutingVerified, alibabaAccountConnected, bridgePort: config.bridgePort, message };
  });
  ipcMain.handle("accio-switch:restart_accio", async () => {
    const message = await launchOrRestartAccio();
    return { restarted: true, accioRunning: true, accioRoutingVerified, alibabaAccountConnected, bridgePort: config.bridgePort, message };
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    show: !allowMultipleInstances,
    width: 1440,
    height: 1024,
    useContentSize: true,
    minWidth: 1000,
    minHeight: 700,
    backgroundColor: "#fafaf8",
    icon: path.join(__dirname, "app-icon.png"),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  const window = mainWindow;
  window.on("page-title-updated", event => event.preventDefault());
  window.setTitle("Accio Switch · Work 0.42 适配版");
  window.on("minimize", (event) => {
    if (allowMultipleInstances) return;
    event.preventDefault();
    window.hide();
    if (tray && process.platform === "win32" && !trayHintShown) {
      trayHintShown = true;
      tray.displayBalloon({
        title: "Accio Switch",
        content: "Accio Switch is still running in the system tray.",
        iconType: "info",
      });
    }
  });
  window.on("closed", () => {
    if (mainWindow === window) mainWindow = null;
  });
  const devUrl = process.env.VITE_DEV_SERVER_URL || "http://127.0.0.1:5173";
  const useDist = app.isPackaged || Boolean(process.env.ACCIO_SWITCH_CAPTURE) || Boolean(process.env.ACCIO_SWITCH_SMOKE);
  if (useDist) window.loadFile(path.join(__dirname, "..", "dist", "index.html"));
  else window.loadURL(devUrl);
  if (process.env.ACCIO_SWITCH_CAPTURE) {
    window.webContents.once("did-finish-load", () => {
      setTimeout(async () => {
        const image = await window.webContents.capturePage();
        const output = process.env.ACCIO_SWITCH_CAPTURE;
        fs.mkdirSync(path.dirname(output), { recursive: true });
        fs.writeFileSync(output, image.toPNG());
        app.quit();
      }, 1600);
    });
  }
  if (process.env.ACCIO_SWITCH_SMOKE) {
    window.webContents.once("did-finish-load", () => {
      setTimeout(async () => {
        const report = await window.webContents.executeJavaScript(`
          (async () => {
            const result = {};
            const snapshot = await window.accioSwitch.invoke('get_snapshot');
            const byText = (text) => [...document.querySelectorAll('button')]
              .find((button) => button.textContent.trim().includes(text));
            result.initialTitle = document.querySelector('h1')?.textContent;
            const limits = [...document.querySelectorAll('.limits-grid input')];
            result.limits = limits.map(field => field.value || field.placeholder);
            const change = (field, value) => {
              Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, value);
              field.dispatchEvent(new Event('input', {bubbles:true}));
            };
            if (limits.length === 2) {
              change(limits[0], '256000');
              change(limits[1], '1024');
              await new Promise(resolve => setTimeout(resolve, 120));
              byText('Save')?.click();
              await new Promise(resolve => setTimeout(resolve, 250));
              const saved = (await window.accioSwitch.invoke('get_snapshot')).config;
              result.savedLimits = [saved.contextOverrides[saved.model],saved.summaryMaxTokens];
            }
            result.baseUrl = snapshot.config?.baseUrl || "";
            result.model = snapshot.config?.model || "";
            result.apiKeyConfigured = Boolean(snapshot.config?.apiKeyConfigured);
            result.imageApiKeyConfigured = Boolean(snapshot.config?.imageApiKeyConfigured);
            const pause = () => new Promise(resolve => setTimeout(resolve, 180));
            const url = () => document.querySelector('input[list="saved-endpoints"]');
            const key = () => document.querySelector('input[data-chat-key]');
            const select = async label => { byText(label).click(); await pause(); };
            const save = async () => { await select('Save'); await pause(); };
            change(key(), 'smoke-' + 'first');
            await pause();
            await save();
            await select('Other OpenAPI');
            result.freshProfile = !key().value && !url().value && key().disabled;
            change(url(), 'https://second.invalid/v1');
            await pause();
            change(key(), 'smoke-' + 'second');
            await pause();
            await select('OpenAI Compatible');
            result.restoredFirst = !key().value && key().placeholder.includes('已加密') && url().value === result.baseUrl;
            await select('Other OpenAPI');
            result.draft = key().value === 'smoke-' + 'second' && key().type === 'password';
            await save();
            await select('OpenAI Compatible');
            await select('Other OpenAPI');
            result.restoredSecond = !key().value && key().placeholder.includes('已加密') && url().value === 'https://second.invalid/v1';
            change(url(), 'https://third.invalid/v1');
            await pause();
            result.addressIsolation = !key().value && !key().placeholder.includes('已加密');
            change(url(), 'https://second.invalid/v1/');
            await pause();
            result.addressRestore = !key().value && key().placeholder.includes('已加密');
            await select('OpenAI Compatible');
            await save();
            const state = await window.accioSwitch.invoke('get_snapshot');
            result.profiles = state.profiles.filter(p => p.apiKeyConfigured).length;
            result.noPlaintext = !JSON.stringify(state).includes('smoke-');
            byText('Settings')?.click();
            await new Promise((resolve) => setTimeout(resolve, 80));
            result.settingsVisible = document.body.textContent.includes('Local service and Accio installation paths.');
            byText('Route')?.click();
            await new Promise((resolve) => setTimeout(resolve, 80));
            byText('Official')?.click();
            await new Promise((resolve) => setTimeout(resolve, 80));
            result.officialMutesCustom = document.querySelector('.custom-config')?.classList.contains('is-muted');
            byText('Custom')?.click();
            const bridge = await window.accioSwitch.invoke('start_bridge');
            result.bridgePort = bridge.bridgePort;
            const health = await fetch('http://127.0.0.1:' + bridge.bridgePort + '/health').then((response) => response.json());
            result.bridgeHealth = health;
            const models = await fetch('http://127.0.0.1:' + bridge.bridgePort + '/api/llm/config/v2').then(r => r.json());
            result.advertised = models[0].modelList[0].contextWindow;
            await window.accioSwitch.invoke('stop_bridge');
            result.bridgeStopped = true;
            return result;
          })()
        `);
        const output = process.env.ACCIO_SWITCH_SMOKE;
        fs.mkdirSync(path.dirname(output), { recursive: true });
        fs.writeFileSync(output, JSON.stringify(report, null, 2));
        app.quit();
      }, 1200);
    });
  }
}

function createTray() {
  if (tray || allowMultipleInstances) return;
  tray = new Tray(path.join(__dirname, "tray-icon.png"));
  tray.setToolTip("Accio Switch · Work 0.42");
  const buildMenu = async () => {
    const accioRunning = await isAccioRunning();
    return Menu.buildFromTemplate([
      {
        label: "Show Accio Switch",
        click: showMainWindow,
      },
      {
        label: accioRunning ? "Restart Accio" : "Launch Accio",
        click: () => {
          launchOrRestartAccio().catch((error) => log("ERROR", error.message));
        },
      },
      { type: "separator" },
      {
        label: "Exit",
        click: () => app.quit(),
      },
    ]);
  };
  tray.on("click", showMainWindow);
  tray.on("right-click", () => {
    buildMenu()
      .then((menu) => tray?.popUpContextMenu(menu))
      .catch((error) => log("ERROR", error.message));
  });
}

function showMainWindow() {
  const window = mainWindow || BrowserWindow.getAllWindows()[0];
  if (!window || window.isDestroyed()) return;
  window.setSkipTaskbar(false);
  if (window.isMinimized()) window.restore();
  window.show();
  window.moveTop();
  window.focus();
}

if (!allowMultipleInstances) {
  app.on("second-instance", () => {
    log("INFO", "Second Accio Switch launch focused the existing window");
    showMainWindow();
  });
}

app.whenReady().then(async () => {
  if (!singleInstanceLock) return;
  if (process.platform === "win32") app.setAppUserModelId("com.accioswitch.desktop");
  loadConfig();
  if (process.env.ACCIO_SWITCH_SMOKE) {
    config.bridgePort = 18787;
    config.model = "demo/default";
    config.cachedModels = [{ id: config.model, contextWindow: 1000000 }];
  }
  if (!allowMultipleInstances && config.mode === "custom" && config.autoStartBridge && apiKey
      && /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//i.test(config.baseUrl)
      && config.cachedModels?.length && config.cachedModels.every(m => !Object.hasOwn(m, "contextWindow"))) {
    await fetchProviderModels({upgrade:true}).catch(() =>
      log("WARN", "Local model capacity unavailable. Use Fetch models to refresh."));
  }
  registerIpc();
  createWindow();
  createTray();
  if (!allowMultipleInstances && config.mode === "custom" && config.autoStartBridge && apiKey) {
    startBridge().catch(error => log("ERROR", error.message));
  }
});

app.on("window-all-closed", async () => {
  await stopBridge();
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  tray?.destroy();
  tray = null;
});
