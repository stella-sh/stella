/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as Effect from "effect/Effect";
import {
  ConnectorRefreshRejectedError,
  deleteConnectorAccessTokens,
  loadConnectorTokenPayload,
  refreshConnectorAccessToken,
} from "../connectors/oauth.js";
import { getProjectRoot } from "./paths.js";
import { loadConfig } from "./config.js";
import { logToFile } from "./logger.js";
import {
  runGoogleWorkspaceEffect,
  tryGoogleWorkspaceOp,
  tryGoogleWorkspaceSync,
} from "./effect-runtime.js";
import {
  GoogleWorkspaceNotConnectedError,
  GoogleWorkspaceProjectRootError,
  GoogleWorkspaceReconnectRequiredError,
} from "./errors.js";
import { GoogleOAuthClient } from "./google-rest.js";

const stellaAppDirFromProjectRoot = () => {
  const projectRoot = getProjectRoot();
  const suffix = "/google-workspace";
  if (!projectRoot.endsWith(suffix)) {
    throw new GoogleWorkspaceProjectRootError();
  }
  return projectRoot.slice(0, -suffix.length);
};

export class AuthManager {
  private client: GoogleOAuthClient | null = null;
  private readonly clientId = loadConfig().clientId;
  private onStatusUpdate: ((message: string) => void) | null = null;

  constructor(
    private scopes: string[],
    private readonly tokenKey: string,
  ) {}

  public setOnStatusUpdate(callback: (message: string) => void) {
    this.onStatusUpdate = callback;
  }

  public dispose(): void {
    this.onStatusUpdate = null;
    this.client = null;
  }

  private getAuthenticatedClientEffect(): Effect.Effect<
    GoogleOAuthClient,
    unknown
  > {
    return Effect.gen({ self: this }, function* () {
      const stellaAppDir = yield* tryGoogleWorkspaceSync(
        stellaAppDirFromProjectRoot,
      );
      const payload = yield* tryGoogleWorkspaceOp(() =>
        loadConnectorTokenPayload(stellaAppDir, this.tokenKey),
      );
      if (!payload?.accessToken) {
        return yield* Effect.fail(new GoogleWorkspaceNotConnectedError());
      }

      const savedScopes = new Set(payload.scopes ?? []);
      const missingScopes = this.scopes.filter(
        (scope) => !savedScopes.has(scope),
      );
      if (missingScopes.length > 0) {
        logToFile(
          `Connector token missing Google Workspace scopes: ${missingScopes.join(", ")}`,
        );
        return yield* Effect.fail(new GoogleWorkspaceReconnectRequiredError());
      }

      const tokenKey = this.tokenKey;
      const client = new GoogleOAuthClient({
        refresh: async (replacing) => {
          const next = await refreshConnectorAccessToken(
            stellaAppDir,
            tokenKey,
            replacing ?? "",
          ).catch((error: unknown) => {
            if (error instanceof ConnectorRefreshRejectedError) {
              throw new GoogleWorkspaceReconnectRequiredError();
            }
            throw error;
          });
          if (!next?.accessToken) throw new GoogleWorkspaceNotConnectedError();
          return {
            access_token: next.accessToken,
            refresh_token: next.refreshToken ?? null,
            expiry_date: next.expiresAt ?? null,
            ...(next.scopes?.length ? { scope: next.scopes.join(" ") } : {}),
            token_type: "Bearer",
          };
        },
      });
      client.setCredentials({
        access_token: payload.accessToken,
        refresh_token: payload.refreshToken,
        expiry_date: payload.expiresAt,
        scope: payload.scopes?.join(" "),
        token_type: "Bearer",
      });
      this.client = client;
      return client;
    });
  }

  public getAuthenticatedClient(): Promise<GoogleOAuthClient> {
    return runGoogleWorkspaceEffect(this.getAuthenticatedClientEffect());
  }

  public clearAuth(): Promise<void> {
    return runGoogleWorkspaceEffect(
      Effect.gen({ self: this }, function* () {
        this.client = null;
        const stellaAppDir = yield* tryGoogleWorkspaceSync(
          stellaAppDirFromProjectRoot,
        );
        yield* tryGoogleWorkspaceOp(() =>
          deleteConnectorAccessTokens(stellaAppDir, [this.tokenKey]),
        );
      }),
    );
  }

  public refreshToken(): Promise<void> {
    return runGoogleWorkspaceEffect(
      Effect.gen({ self: this }, function* () {
        this.onStatusUpdate?.("Refreshing Google Workspace connection...");
        const client = yield* this.getAuthenticatedClientEffect();
        yield* tryGoogleWorkspaceOp(() => client.refreshAccessToken());
      }),
    );
  }

}
