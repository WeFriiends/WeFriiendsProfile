const TERMS_FORM_ENABLED_AT = "2026-11-02T00:00:00Z";
const DEFAULT_MAX_ITERATIONS = 10;
const USERS_PER_PAGE = 100;

type Auth0User = {
  user_id: string;
  created_at: string;
};

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type CleanupSummary = {
  dryRun: boolean;
  iterations: number;
  candidates: number;
  deleted: number;
  alreadyDeleted: number;
};

type AbandonedGoogleUsersCleanupOptions = {
  domain?: string;
  clientId?: string;
  clientSecret?: string;
  dryRun?: boolean;
  maxIterations?: number;
  fetch?: FetchLike;
  sleep?: (milliseconds: number) => Promise<void>;
  now?: () => Date;
  log?: Pick<Console, "log" | "warn">;
};

/**
 * Removes Google identities that were created before accepting the terms form.
 * Deletion is deliberately disabled unless AUTH0_ABANDONED_USERS_DRY_RUN=false.
 */
export class AbandonedGoogleUsersCleanupService {
  private readonly domain: string;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly dryRun: boolean;
  private readonly maxIterations: number;
  private readonly fetch: FetchLike;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly now: () => Date;
  private readonly log: Pick<Console, "log" | "warn">;

  constructor(options: AbandonedGoogleUsersCleanupOptions = {}) {
    this.domain = (options.domain ?? process.env.AUTH0_DOMAIN ?? "").replace(/^https?:\/\//, "").replace(/\/$/, "");
    this.clientId = options.clientId ?? process.env.AUTH0_M2M_CLIENT_ID ?? "";
    this.clientSecret = options.clientSecret ?? process.env.AUTH0_M2M_CLIENT_SECRET ?? "";
    this.dryRun = options.dryRun ?? process.env.AUTH0_ABANDONED_USERS_DRY_RUN !== "false";
    this.maxIterations = options.maxIterations ?? this.readMaxIterations();
    this.fetch = options.fetch ?? fetch;
    this.sleep = options.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
    this.now = options.now ?? (() => new Date());
    this.log = options.log ?? console;
  }

  async run(): Promise<CleanupSummary> {
    const summary: CleanupSummary = {
      dryRun: this.dryRun,
      iterations: 0,
      candidates: 0,
      deleted: 0,
      alreadyDeleted: 0,
    };

    this.assertConfigured();
    const accessToken = await this.getManagementToken();

    for (let iteration = 1; iteration <= this.maxIterations; iteration += 1) {
      const users = await this.findCandidates(accessToken);
      summary.iterations = iteration;
      summary.candidates += users.length;

      if (users.length === 0) {
        break;
      }

      for (const user of users) {
        if (this.dryRun) {
          this.log.log(`[Auth0 cleanup] dry-run candidate user_id=${user.user_id} created_at=${user.created_at}`);
          continue;
        }

        const result = await this.deleteUser(accessToken, user.user_id);
        if (result === "deleted") {
          summary.deleted += 1;
          this.log.log(`[Auth0 cleanup] deleted user_id=${user.user_id} created_at=${user.created_at}`);
        } else {
          summary.alreadyDeleted += 1;
          this.log.log(`[Auth0 cleanup] already absent user_id=${user.user_id} created_at=${user.created_at}`);
        }
      }

      // A dry run must not repeatedly report the same first search page.
      if (this.dryRun || users.length < USERS_PER_PAGE) {
        break;
      }
    }

    if (!this.dryRun && summary.iterations === this.maxIterations) {
      this.log.warn(`[Auth0 cleanup] stopped after configured iteration limit (${this.maxIterations})`);
    }
    this.log.log(`[Auth0 cleanup] finished dry_run=${summary.dryRun} iterations=${summary.iterations} candidates=${summary.candidates} deleted=${summary.deleted} already_deleted=${summary.alreadyDeleted}`);
    return summary;
  }

  private async getManagementToken(): Promise<string> {
    const response = await this.requestWithRateLimitRetry(`https://${this.domain}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grant_type: "client_credentials",
        client_id: this.clientId,
        client_secret: this.clientSecret,
        audience: `https://${this.domain}/api/v2/`,
      }),
    });
    if (!response.ok) {
      throw new Error(`[Auth0 cleanup] token request failed: ${response.status}`);
    }
    const body = (await response.json()) as { access_token?: string };
    if (!body.access_token) {
      throw new Error("[Auth0 cleanup] token response did not include access_token");
    }
    return body.access_token;
  }

  private async findCandidates(accessToken: string): Promise<Auth0User[]> {
    const cutoff = new Date(this.now().getTime() - 72 * 60 * 60 * 1000).toISOString();
    const query = `created_at:[${TERMS_FORM_ENABLED_AT} TO ${cutoff}] AND NOT _exists_:app_metadata.terms_version AND identities.provider:"google-oauth2"`;
    const url = new URL(`https://${this.domain}/api/v2/users`);
    url.searchParams.set("search_engine", "v3");
    url.searchParams.set("q", query);
    url.searchParams.set("per_page", String(USERS_PER_PAGE));
    url.searchParams.set("page", "0");
    url.searchParams.set("include_totals", "false");

    const response = await this.requestWithRateLimitRetry(url.toString(), {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    if (!response.ok) {
      throw new Error(`[Auth0 cleanup] user search failed: ${response.status}`);
    }
    return (await response.json()) as Auth0User[];
  }

  private async deleteUser(accessToken: string, userId: string): Promise<"deleted" | "already_deleted"> {
    const response = await this.requestWithRateLimitRetry(
      `https://${this.domain}/api/v2/users/${encodeURIComponent(userId)}`,
      { method: "DELETE", headers: { authorization: `Bearer ${accessToken}` } },
    );
    if (response.status === 404) {
      return "already_deleted";
    }
    if (!response.ok) {
      throw new Error(`[Auth0 cleanup] delete failed for ${userId}: ${response.status}`);
    }
    return "deleted";
  }

  private async requestWithRateLimitRetry(url: string, init: RequestInit): Promise<Response> {
    while (true) {
      const response = await this.fetch(url, init);
      if (response.status !== 429) {
        return response;
      }
      const retryAfter = response.headers.get("retry-after");
      const waitMilliseconds = this.retryAfterMilliseconds(retryAfter);
      this.log.warn(`[Auth0 cleanup] rate limited; retrying in ${waitMilliseconds}ms`);
      await this.sleep(waitMilliseconds);
    }
  }

  private retryAfterMilliseconds(retryAfter: string | null): number {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return seconds * 1000;
    }
    if (retryAfter) {
      const dateMilliseconds = new Date(retryAfter).getTime() - this.now().getTime();
      if (Number.isFinite(dateMilliseconds) && dateMilliseconds > 0) {
        return dateMilliseconds;
      }
    }
    return 1000;
  }

  private readMaxIterations(): number {
    const parsed = Number(process.env.AUTH0_ABANDONED_USERS_MAX_ITERATIONS);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_ITERATIONS;
  }

  private assertConfigured(): void {
    if (!this.domain || !this.clientId || !this.clientSecret) {
      throw new Error("[Auth0 cleanup] AUTH0_DOMAIN, AUTH0_M2M_CLIENT_ID and AUTH0_M2M_CLIENT_SECRET must be configured");
    }
  }
}
