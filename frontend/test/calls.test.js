import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const store = new Map();
beforeEach(() => {
  store.clear();
  vi.stubGlobal("localStorage", { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) });
  vi.stubGlobal("history", { state: null, replaceState: vi.fn() });
});
afterEach(() => vi.unstubAllGlobals());

const load = () => import("../src/lib/calls.js");
const at = (href) => vi.stubGlobal("location", new URL(href));

describe("call links", () => {
  it("keeps the first valid ?call= and cleans the address bar", async () => {
    const { captureCall, pendingCall } = await load();
    at("https://tradrbot.com/trade?call=Alpha&x=1");
    captureCall();
    expect(pendingCall()).toBe("alpha");
    expect(history.replaceState).toHaveBeenCalledWith(null, "", "/trade?x=1");
    at("https://tradrbot.com/?call=beta");
    captureCall();
    expect(pendingCall()).toBe("alpha");
  });

  it("ignores codes the indexer would refuse", async () => {
    const { captureCall, pendingCall } = await load();
    at("https://tradrbot.com/?call=%3Cscript%3E");
    captureCall();
    expect(pendingCall()).toBeNull();
  });

  it("a declined signature keeps the code; a settled answer drops it", async () => {
    const { acceptCall, pendingCall } = await load();
    store.set("tb-call", "alpha");
    const declined = { user: "W", signMessage: () => Promise.reject(Object.assign(new Error("no"), { code: 4001 })) };
    expect(await acceptCall(declined)).toBe(4001);
    expect(pendingCall()).toBe("alpha");
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 409, json: async () => ({ code: "ALREADY_TRADING" }) })));
    expect(await acceptCall({ user: "W", signMessage: async () => "sig" })).toBe("ALREADY_TRADING");
    expect(pendingCall()).toBeNull();
  });

  it("signs the same text the indexer checks", async () => {
    const { callMessage } = await load();
    expect(callMessage("W", "alpha", 0)).toBe("TradrBot call\nI came from: alpha\nWallet: W\nIssued: 1970-01-01T00:00:00.000Z\nCluster: devnet");
  });
});
