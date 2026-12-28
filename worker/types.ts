export interface Env {
  DB: D1Database;
  R2_BUCKET: R2Bucket;
  ASSETS?: Fetcher;
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
  OWNER_EMAIL?: string;
  MCP_API_KEY?: string;
  DEV_BYPASS_AUTH?: string;
}

export interface AuthVariables {
  userEmail: string;
  mcpScopes?: string[];
}
