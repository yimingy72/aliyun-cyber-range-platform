package cyberrange.keycloak;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

import com.fasterxml.jackson.databind.JsonNode;
import jakarta.ws.rs.Consumes;
import jakarta.ws.rs.HeaderParam;
import jakarta.ws.rs.POST;
import jakarta.ws.rs.core.MediaType;
import jakarta.ws.rs.core.Response;
import jakarta.ws.rs.ext.Provider;
import org.keycloak.Config;
import org.keycloak.authentication.authenticators.util.AuthenticatorUtils;
import org.keycloak.events.Details;
import org.keycloak.events.Errors;
import org.keycloak.events.EventBuilder;
import org.keycloak.events.EventType;
import org.keycloak.models.AbstractKeycloakTransaction;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.KeycloakSessionFactory;
import org.keycloak.models.ModelException;
import org.keycloak.models.SingleUseObjectProvider;
import org.keycloak.models.UserCredentialModel;
import org.keycloak.models.credential.PasswordCredentialModel;
import org.keycloak.services.managers.AppAuthManager;
import org.keycloak.services.managers.AuthenticationManager;
import org.keycloak.services.managers.BruteForceProtector;
import org.keycloak.services.resource.RealmResourceProvider;
import org.keycloak.services.resource.RealmResourceProviderFactory;

public final class PlatformPasswordResourceFactory implements RealmResourceProviderFactory {
    @Override
    public RealmResourceProvider create(KeycloakSession session) {
        return new RealmResourceProvider() {
            @Override public Object getResource() { return new PasswordResource(session); }
            @Override public void close() {}
        };
    }

    @Override public void init(Config.Scope config) {}
    @Override public void postInit(KeycloakSessionFactory factory) {}
    @Override public void close() {}
    @Override public String getId() { return "platform-password"; }

    @Provider
    public static final class PasswordResource {
        private final KeycloakSession session;

        PasswordResource(KeycloakSession session) {
            this.session = session;
        }

        @POST
        @Consumes(MediaType.APPLICATION_JSON)
        public Response change(@HeaderParam("X-Platform-Client-Secret") String secret, JsonNode body) {
            var context = session.getContext();
            var realm = context.getRealm();
            var auth = new AppAuthManager.BearerTokenAuthenticator(session).setAudience("cyber-range-web").authenticate();
            if (auth == null || auth.session() == null || auth.session().isOffline() || !auth.user().isEnabled()) {
                return error(401, "SESSION_INACTIVE");
            }
            var client = auth.client();
            var clientId = System.getenv("OIDC_UNIFIED_CLIENT_ID");
            var expectedClient = clientId == null || clientId.isBlank() ? "cyber-range" : clientId.trim();
            var scopes = auth.token().getScope() == null ? Set.<String>of() : new java.util.HashSet<>(Arrays.asList(auth.token().getScope().split("\\s+")));
            if (client == null || !expectedClient.equals(client.getClientId()) || client.isPublicClient()
                || !sameSecret(client.getSecret(), secret) || !scopes.contains("web-access") || scopes.contains("mcp-access")) {
                return error(403, "WEB_CLIENT_REQUIRED");
            }
            var currentPassword = password(body, "currentPassword");
            var newPassword = password(body, "newPassword");
            if (currentPassword == null || newPassword == null || newPassword.isBlank() || newPassword.equals(currentPassword)) {
                return error(400, "PASSWORD_POLICY_REJECTED");
            }
            var user = auth.user();
            if (!lockPasswordChange(realm.getId(), user.getId())) return error(409, "PASSWORD_CHANGE_PENDING");
            var event = new EventBuilder(realm, session, context.getConnection()).event(EventType.UPDATE_CREDENTIAL)
                .user(user).client(client).session(auth.session()).detail(Details.CREDENTIAL_TYPE, PasswordCredentialModel.TYPE);
            var protector = session.getProvider(BruteForceProtector.class);
            var locked = AuthenticatorUtils.getDisabledByBruteForceEventError(protector, session, realm, user);
            if (locked != null) {
                event.error(locked);
                return error(429, "PASSWORD_VERIFICATION_LIMITED");
            }
            if (!user.credentialManager().isValid(UserCredentialModel.password(currentPassword))) {
                if (realm.isBruteForceProtected()) {
                    protector.failedLogin(realm, user, context.getConnection(), context.getUri(), Set.of(PasswordCredentialModel.TYPE));
                }
                event.error(Errors.INVALID_USER_CREDENTIALS);
                return error(400, "CURRENT_PASSWORD_INVALID");
            }
            try {
                if (!user.credentialManager().updateCredential(UserCredentialModel.password(newPassword, false))) {
                    return error(503, "PASSWORD_CHANGE_UNAVAILABLE");
                }
            } catch (ModelException failure) {
                event.error(Errors.PASSWORD_REJECTED);
                return error(400, "PASSWORD_POLICY_REJECTED");
            }
            AuthenticationManager.backchannelLogout(session, auth.session(), false);
            event.success();
            return Response.noContent().header("Cache-Control", "no-store").build();
        }

        private boolean lockPasswordChange(String realmId, String userId) {
            var locks = session.singleUseObjects();
            var key = "platform-password:" + realmId + ":" + userId;
            if (!locks.putIfAbsent(key, 120)) return false;
            var owner = Map.of("request", UUID.randomUUID().toString());
            if (!locks.replace(key, owner)) return false;
            session.getTransactionManager().enlistAfterCompletion(new AbstractKeycloakTransaction() {
                @Override protected void commitImpl() { release(); }
                @Override protected void rollbackImpl() { release(); }
                private void release() {
                    if (owner.equals(locks.get(key))) locks.remove(key);
                }
            });
            return true;
        }

        private static boolean sameSecret(String expected, String actual) {
            return expected != null && !expected.isBlank() && actual != null && actual.length() <= 4096
                && MessageDigest.isEqual(expected.getBytes(StandardCharsets.UTF_8), actual.getBytes(StandardCharsets.UTF_8));
        }

        private static String password(JsonNode body, String field) {
            var node = body == null ? null : body.get(field);
            var value = node != null && node.isTextual() ? node.asText() : null;
            return value != null && !value.isEmpty() && value.length() <= 4096 ? value : null;
        }

        private static Response error(int status, String code) {
            return Response.status(status).type(MediaType.APPLICATION_JSON_TYPE).entity(Map.of("code", code))
                .header("Cache-Control", "no-store").build();
        }
    }
}
