import { defineConfig, devices } from "@playwright/test";

/**
 * Tests de bout en bout : le jeu d'exemple est construit puis servi exactement comme en
 * production (un seul serveur Node : application + WebSockets), et piloté par de vrais
 * navigateurs — un écran d'hôte sur « PC » et des joueurs sur « téléphones » émulés.
 * Les exemples de simulation (`examples/sim-playground`) et de dessin (`examples/draw-board`) sont
 * construits et servis à part.
 */
const PORT = 4173;
const FAKE_DISCORD_PORT = 4174;
/** Exemple @gamecore/sim (application statique servie par `vite preview`). */
const SIM_PLAYGROUND_PORT = 4175;
/** Exemple @gamecore/draw (application statique servie par `vite preview`). */
const DRAW_BOARD_PORT = 4176;
const CI = Boolean(process.env.CI);

export default defineConfig({
  testDir: "e2e",
  fullyParallel: true,
  forbidOnly: CI,
  retries: CI ? 1 : 0,
  workers: CI ? 2 : undefined,
  reporter: CI ? [["github"], ["html", { open: "never" }]] : [["list"]],
  timeout: 60_000,
  expect: { timeout: 10_000 },
  use: {
    baseURL: `http://localhost:${PORT}`,
    locale: "fr-FR",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        // Fausse caméra et faux micro, autorisés sans fenêtre de confirmation : les webcams se
        // testent sans matériel.
        launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] },
      },
    },
  ],
  webServer: [
    {
      // Faux Discord (OAuth2 et API) : la connexion Discord se teste sans Internet.
      command: "node e2e/fake-discord.ts",
      url: `http://localhost:${FAKE_DISCORD_PORT}/healthz`,
      reuseExistingServer: !CI,
      env: { FAKE_DISCORD_PORT: String(FAKE_DISCORD_PORT) },
    },
    {
      command: "pnpm --filter @gamecore/example-buzzer build && pnpm --filter @gamecore/example-buzzer start",
      url: `http://localhost:${PORT}/healthz`,
      reuseExistingServer: !CI,
      timeout: 120_000,
      env: {
        PORT: String(PORT),
        ALLOWED_ORIGINS: `http://localhost:${PORT}`,
        // Tous les navigateurs de test partagent l'adresse 127.0.0.1 : on relève les limites par IP.
        ROOMS_PER_MINUTE_PER_IP: "1000",
        FAILED_JOINS_PER_MINUTE: "1000",
        DISCORD_CLIENT_ID: "fake-client",
        DISCORD_CLIENT_SECRET: "fake-secret",
        DISCORD_REDIRECT_URI: `http://localhost:${PORT}/auth/discord`,
        DISCORD_API_BASE: `http://localhost:${FAKE_DISCORD_PORT}/api/v10`,
        DISCORD_AUTHORIZE_URL: `http://localhost:${FAKE_DISCORD_PORT}/oauth2/authorize`,
        // Vrai serveur LiveKit (CI) : transmis seulement s'il est configuré.
        ...(process.env.LIVEKIT_URL && {
          LIVEKIT_URL: process.env.LIVEKIT_URL,
          LIVEKIT_API_KEY: process.env.LIVEKIT_API_KEY ?? "",
          LIVEKIT_API_SECRET: process.env.LIVEKIT_API_SECRET ?? "",
        }),
      },
    },
    {
      command:
        "pnpm --filter @gamecore/example-sim-playground build && pnpm --filter @gamecore/example-sim-playground preview",
      url: `http://localhost:${SIM_PLAYGROUND_PORT}`,
      reuseExistingServer: !CI,
      timeout: 120_000,
      env: { PORT: String(SIM_PLAYGROUND_PORT) },
    },
    {
      command:
        "pnpm --filter @gamecore/example-draw-board build && pnpm --filter @gamecore/example-draw-board preview",
      url: `http://localhost:${DRAW_BOARD_PORT}`,
      reuseExistingServer: !CI,
      timeout: 120_000,
      env: { PORT: String(DRAW_BOARD_PORT) },
    },
  ],
});
