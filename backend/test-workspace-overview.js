"use strict";
const assert = require("node:assert/strict");
const { workspaceOverview, probeServerCluster } = require("./workspace-overview");
(async () => {
  const first = await workspaceOverview({ workDir: "/data/xuanyu-build-console", dataDir: "/nonexistent-test-user" });
  assert.equal(first.connections[0].status, "unconfigured");
  assert.equal(first.servers.length, 2);
  assert.equal(first.services.length, 3);
  assert.equal(first.serverCluster, undefined);
  assert.equal(first, await workspaceOverview({ workDir: "/data/xuanyu-build-console", dataDir: "/nonexistent-test-user" }));
  const other = await workspaceOverview({ workDir: "/tmp", dataDir: "/different-test-user" });
  assert.equal(other.connections.length, 0);
  assert.equal(other.services.length, 2);
  assert.ok(!JSON.stringify(first).includes(".p8"));

  const cluster = await probeServerCluster({
    unitProbe: async (unit) => (unit === "xray.service" ? "inactive" : "active"),
    tcpProbe: async (host, port) => {
      if (host === "35.185.131.81") return { ok: true, latencyMs: port === 443 ? 35 : 40 };
      return { ok: false, latencyMs: null };
    },
    localMetrics: () => ({ cpuCount: 2, load1m: 0.25, memTotalGb: 8, memUsedGb: 2.4, memPercent: 30, uptimeSec: 7200 }),
  });
  assert.equal(cluster.length, 4);
  assert.equal(cluster[0].status, "degraded");
  assert.equal(cluster[0].metrics.memPercent, 30);
  assert.equal(cluster[1].status, "online");
  assert.equal(cluster[1].latencyMs, 35);
  assert.equal(cluster[2].status, "offline");
  assert.equal(cluster[2].latencyMs, null);
  assert.equal(cluster[3].id, "us-free-ubuntu");
  assert.equal(cluster[3].status, "offline");

  const driftServers = [{
    id: "tw-vpn",
    name: "台湾彰化 · VPN 节点",
    hostname: "tw-vpn",
    gcpInstance: "tw-vpn",
    region: "台湾彰化",
    flag: "🇹🇼",
    provider: "GCP · asia-east1-b",
    ip: "34.80.144.220",
    spec: "2共享C / 1G / 10G",
    role: "Xray Reality 节点",
    isLocal: false,
    tcpChecks: [{ label: "Xray Reality", port: 443 }],
  }];
  const recovered = await probeServerCluster({
    servers: driftServers,
    tcpProbe: async (host) => (host === "35.185.131.81" ? { ok: true, latencyMs: 28 } : { ok: false, latencyMs: null }),
    gcpIpSync: async () => ({ "tw-vpn": "35.185.131.81" }),
  });
  assert.equal(recovered[0].status, "online");
  assert.equal(recovered[0].ip, "35.185.131.81");
  assert.equal(recovered[0].latencyMs, 28);
  console.log("workspace overview tests passed");
})().catch(error => { console.error(error); process.exitCode = 1; });
