import * as AuthSession from 'expo-auth-session';
import * as WebBrowser from 'expo-web-browser';
import { useEffect } from 'react';

// Cognito as the mobile channel's identity provider. A native app can't run
// the web channel's in-page redirect flow, so it runs the OAuth + PKCE flow in
// a system browser against the Cognito Hosted UI and sends the resulting ID
// token as a bearer on every API call. The domain validates it with the same
// shared verifier the Lambdas use.
//
// Config-gated like every other channel: with the EXPO_PUBLIC_COGNITO_* vars
// unset the hook is inert and the app talks to the open demo API unchanged.
WebBrowser.maybeCompleteAuthSession();

const DOMAIN = process.env.EXPO_PUBLIC_COGNITO_DOMAIN; // <prefix>.auth.<region>.amazoncognito.com
const CLIENT_ID = process.env.EXPO_PUBLIC_COGNITO_CLIENT_ID;

export const authEnabled = Boolean(DOMAIN && CLIENT_ID);

let currentToken: string | null = null;
/** The bearer attached to API requests; null until the user signs in (or when
 * Cognito is unprovisioned). Read by the openapi-fetch middleware in App.tsx. */
export function getAuthToken(): string | null {
  return currentToken;
}

const discovery: AuthSession.DiscoveryDocument | null = DOMAIN
  ? {
      authorizationEndpoint: `https://${DOMAIN}/oauth2/authorize`,
      tokenEndpoint: `https://${DOMAIN}/oauth2/token`,
    }
  : null;

/** Drives the Cognito Hosted UI sign-in. Returns whether auth is enabled,
 * whether the request is ready, and a `signIn` to launch the browser flow. */
export function useCognitoAuth(): { enabled: boolean; ready: boolean; signIn: () => void } {
  const redirectUri = AuthSession.makeRedirectUri();
  const [request, response, promptAsync] = AuthSession.useAuthRequest(
    { clientId: CLIENT_ID ?? '', redirectUri, scopes: ['openid', 'email'], usePKCE: true },
    discovery ?? { authorizationEndpoint: '', tokenEndpoint: '' },
  );

  useEffect(() => {
    if (response?.type === 'success' && discovery && request?.codeVerifier) {
      AuthSession.exchangeCodeAsync(
        {
          clientId: CLIENT_ID ?? '',
          code: response.params.code,
          redirectUri,
          extraParams: { code_verifier: request.codeVerifier },
        },
        discovery,
      )
        .then((tokens) => {
          // The ID token, not the access token — the domain verifier requires
          // token_use === "id".
          currentToken = tokens.idToken ?? null;
        })
        .catch(() => {});
    }
  }, [response, request, redirectUri]);

  return { enabled: authEnabled, ready: Boolean(request), signIn: () => void promptAsync() };
}
