import dotenv from "dotenv";
import cron from "node-cron";
import { createApp } from "./config/app";
import { connectDatabase } from "./config/database";
import { ReportService } from "./modules/report/report.service";
import { AbandonedGoogleUsersCleanupService } from "./modules/auth0/abandonedGoogleUsersCleanup.service";

dotenv.config();

const startServer = async (): Promise<void> => {
  const app = createApp();
  const PORT = process.env.PORT || 8080;

  await connectDatabase();

  // Weekly admin digest — every Monday at 08:00
  const reportService = new ReportService();
  cron.schedule("0 8 * * 1", () => {
    console.log("Running weekly report digest...");
    reportService.sendWeeklyDigest().catch((err) =>
      console.error("Weekly digest error:", err)
    );
  });

  // Every day at 03:00 UTC. Dry-run is enabled by default; see README before enabling deletion.
  const abandonedGoogleUsersCleanup = new AbandonedGoogleUsersCleanupService();
  cron.schedule("0 3 * * *", () => {
    abandonedGoogleUsersCleanup.run().catch((err) =>
      console.error("Auth0 abandoned Google users cleanup error:", err)
    );
  }, { timezone: "UTC" });

  app.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}/api-docs`);
  });
};

export default startServer;
