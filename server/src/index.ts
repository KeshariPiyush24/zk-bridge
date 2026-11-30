import { buildServer } from "./server.js";

async function main() {
  const app = await buildServer();

  const start = async () => {
    try {
      const config = (app as any).config;
      await app.listen({ host: config.ZKB_HOST, port: config.ZKB_PORT });
      console.log(
        `Server listening on ${config.ZKB_HOST}:${config.ZKB_PORT}`
      );
    } catch (err) {
      app.log.error(err);
      process.exit(1);
    }
  };

  const shutdown = async (signal: string) => {
    console.log(`\nReceived ${signal}, shutting down gracefully...`);
    try {
      // Graceful shutdown: close the server and shutdown workers
      await app.close();
      console.log("Server closed");
      process.exit(0);
    } catch (err) {
      console.error("Error during shutdown:", err);
      process.exit(1);
    }
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  await start();
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
