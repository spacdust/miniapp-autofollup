import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import cors from "cors";
import express from "express";
import { Server as SocketIOServer } from "socket.io";
import { createApiRouter } from "./api/routes.js";
import { env } from "./config/env.js";
import { initDb } from "./database/db.js";
import { recordActivity, setActivityIo } from "./utils/activityLog.js";
import { logger } from "./utils/logger.js";
import { getAllWaStates, startAllAccounts } from "./whatsapp/client.js";
import { startFollowUpScheduler } from "./whatsapp/followUpScheduler.js";

async function bootstrap(): Promise<void> {
  initDb();

  const app = express();
  app.use(
    cors({
      origin: env.nodeEnv === "production" ? true : env.clientOrigin,
      credentials: true,
    })
  );
  app.use(express.json({ limit: "12mb" }));

  const uploadsDir = path.join(env.rootDir, "data", "uploads");
  fs.mkdirSync(uploadsDir, { recursive: true });
  app.use("/api/uploads", express.static(uploadsDir));

  const server = http.createServer(app);
  const io = new SocketIOServer(server, {
    cors: {
      origin: env.nodeEnv === "production" ? true : env.clientOrigin,
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
    },
  });

  io.on("connection", (socket) => {
    const states = getAllWaStates();
    for (const wa of Object.values(states)) {
      socket.emit("wa:status", {
        accountId: wa.accountId,
        status: wa.status,
        phone: wa.phone,
        name: wa.name,
        labelsWarning: wa.labelsWarning ?? null,
        pairingCode: wa.pairingCode ?? null,
      });
      if (wa.status === "qr" && wa.qr) {
        socket.emit("wa:qr", { accountId: wa.accountId, qr: wa.qr });
      }
    }
  });

  app.use("/api", createApiRouter(io));
  setActivityIo(io);
  recordActivity({
    category: "system",
    action: "server.start",
    actor: "system",
    summary: `Server AutoFollowUp dijalankan pada port ${env.port}`,
  });

  const clientDist = path.join(env.rootDir, "client", "dist");
  if (fs.existsSync(clientDist)) {
    app.use(express.static(clientDist));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(clientDist, "index.html"));
    });
  }

  server.on("error", (err) => {
    logger.error({ err, port: env.port }, "HTTP server error");
    process.exit(1);
  });

  server.listen(env.port, () => {
    logger.info({ port: env.port }, "AutoFollowUp Multi-Account server running");
  });

  await startAllAccounts(io);
  startFollowUpScheduler(io);
}

process.on("unhandledRejection", (reason) => {
  logger.error({ err: reason }, "Unhandled promise rejection (kept alive)");
});

process.on("uncaughtException", (err) => {
  logger.error({ err }, "Uncaught exception (kept alive)");
});

bootstrap().catch((err) => {
  logger.error({ err }, "Fatal startup error");
  process.exit(1);
});
