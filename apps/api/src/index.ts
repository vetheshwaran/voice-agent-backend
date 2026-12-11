import { buildApp } from "./app.mjs";
import { bootstrapStaff } from "./clinic.js";
import { config } from "./config.js";
import { startWorker } from "./worker.js";

const app = await buildApp();
await bootstrapStaff();
startWorker();
await app.listen({ port: config.PORT, host: "0.0.0.0" });
