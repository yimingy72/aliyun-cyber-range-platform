package cyberrange.keycloak;

import java.io.IOException;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Map;

import com.fasterxml.jackson.databind.JsonNode;
import jakarta.ws.rs.core.MediaType;
import jakarta.ws.rs.core.MultivaluedMap;
import jakarta.ws.rs.core.MultivaluedHashMap;
import jakarta.ws.rs.core.Response;
import org.keycloak.authentication.AuthenticationFlowContext;
import org.keycloak.authentication.AuthenticationFlowError;
import org.keycloak.authentication.Authenticator;
import org.keycloak.authentication.authenticators.browser.UsernamePasswordForm;
import org.keycloak.authentication.authenticators.browser.UsernamePasswordFormFactory;
import org.keycloak.authentication.authenticators.util.AuthenticatorUtils;
import org.keycloak.events.Details;
import org.keycloak.forms.login.LoginFormsProvider;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.UserModel;
import org.keycloak.models.utils.KeycloakModelUtils;
import org.keycloak.provider.ProviderConfigProperty;
import org.keycloak.services.messages.Messages;
import org.keycloak.sessions.AuthenticationSessionModel;
import org.keycloak.util.JsonSerialization;

public final class PlatformBrowserLoginFactory extends UsernamePasswordFormFactory {
    private static final String API_URL = "platform-api-url";

    @Override
    public String getId() {
        return "platform-browser-login";
    }

    @Override
    public String getDisplayType() {
        return "Platform Username Password Form";
    }

    @Override
    public Authenticator create(KeycloakSession session) {
        return new BrowserLogin(session);
    }

    @Override
    public boolean isConfigurable() {
        return true;
    }

    @Override
    public List<ProviderConfigProperty> getConfigProperties() {
        return List.of(new ProviderConfigProperty(API_URL, "Platform API URL", "Private URL for the platform API",
            ProviderConfigProperty.STRING_TYPE, "http://api:3001"));
    }

    private static final class BrowserLogin extends UsernamePasswordForm {
        private static final String STAFF = "platform-staff";
        private static final String CHOICES = "platform-browser-choices";
        private static final HttpClient HTTP = HttpClient.newBuilder()
            .version(HttpClient.Version.HTTP_1_1)
            .connectTimeout(Duration.ofSeconds(3)).build();

        BrowserLogin(KeycloakSession session) {
            super(session);
        }

        @Override
        public void authenticate(AuthenticationFlowContext context) {
            if (platformBrowser(context)) prepareForm(context);
            super.authenticate(context);
        }

        @Override
        public void action(AuthenticationFlowContext context) {
            if (!platformBrowser(context)) {
                super.action(context);
                return;
            }
            prepareForm(context);
            MultivaluedMap<String, String> form = context.getHttpRequest().getDecodedFormParameters();
            String username = form.getFirst("username");
            if ("1".equals(form.getFirst("platformLookup"))) {
                try {
                    List<Option> options = options(context, username);
                    rememberChoices(context, username, options);
                    String action = context.getActionUrl(context.generateAccessCode()).toString();
                    context.challenge(Response.ok(Map.of(
                        "options", options.size() > 1 ? options.stream().map(Option::label).toList() : List.of(),
                        "action", action))
                        .type(MediaType.APPLICATION_JSON).header("Cache-Control", "no-store").build());
                } catch (DirectoryUnavailable error) {
                    context.challenge(Response.status(error.status)
                        .type(MediaType.APPLICATION_JSON)
                        .entity(Map.of("error", error.status == 429 ? "rate_limited" : "unavailable"))
                        .header("Cache-Control", "no-store").build());
                }
                return;
            }
            super.action(context);
        }

        @Override
        protected boolean validateForm(AuthenticationFlowContext context, MultivaluedMap<String, String> form) {
            if (!platformBrowser(context)) return super.validateForm(context, form);
            String username = form.getFirst("username");
            if (username == null || username.isBlank()) return super.validateForm(context, form);
            try {
                Snapshot snapshot = previousChoices(context);
                String selection = form.getFirst("platformClass");
                if (snapshot != null && !username.equals(snapshot.username())) {
                    reject(context, username);
                    return false;
                }
                List<Option> options = snapshot == null ? options(context, username) : snapshot.options();
                Option selected;
                if (selection == null || selection.isEmpty()) {
                    if (options.size() > 1) {
                        rememberChoices(context, username, options);
                        context.challenge(loginForm(context, username)
                            .setAttribute("platformClassOptions", options.stream().map(Option::label).toList()).createLoginUsernamePassword());
                        return false;
                    }
                    if (options.isEmpty()) {
                        reject(context, username);
                        return false;
                    }
                    selected = options.getFirst();
                } else {
                    selected = snapshot == null ? null : options.stream().filter(option -> option.id().equals(selection)).findFirst().orElse(null);
                    if (selected == null) {
                        reject(context, username);
                        return false;
                    }
                }
                if (STAFF.equals(selected.id())) {
                    UserModel staff = findDirectoryUser(context, username);
                    if (staff != null && staff.isEnabled() && staff.getId().equals(selected.binding())) return super.validateForm(context, form);
                    reject(context, username);
                    return false;
                }
                AuthenticationSessionModel session = context.getAuthenticationSession();
                JsonNode match = directory(context, Map.of("username", username, "classId", selected.id(), "binding", selected.binding(),
                    "address", context.getConnection().getRemoteAddr(), "state", session.getClientNote("state"),
                    "codeChallenge", session.getClientNote("code_challenge")));
                String subject = match.path("subject").asText();
                UserModel learner = subject.isEmpty() ? null : context.getSession().users().getUserById(context.getRealm(), subject);
                if (learner == null) {
                    reject(context, username);
                    return false;
                }
                context.getEvent().detail(Details.USERNAME, username).user(learner);
                session.setAuthNote(ATTEMPTED_USERNAME, learner.getUsername());
                if (!enabledUser(context, learner) || !validatePassword(context, learner, form, true)) return false;
                context.setUser(learner);
                return true;
            } catch (DirectoryUnavailable error) {
                if (error.status == 401 || error.status == 400) reject(context, username);
                else context.challenge(loginForm(context, username)
                    .setError(error.status == 429 ? "platformLoginRateLimited" : "platformLoginUnavailable")
                    .createLoginUsernamePassword());
                return false;
            }
        }

        private static boolean platformBrowser(AuthenticationFlowContext context) {
            AuthenticationSessionModel session = context.getAuthenticationSession();
            String scopes = session.getClientNote("scope");
            String redirect = session.getRedirectUri();
            if (scopes == null || redirect == null) return false;
            List<String> requested = Arrays.asList(scopes.split("\\s+"));
            return "cyber-range".equals(session.getClient().getClientId())
                && "/admin/callback".equals(URI.create(redirect).getPath())
                && requested.contains("web-access") && !requested.contains("mcp-access")
                && "login".equals(session.getClientNote("prompt"))
                && session.getClientNote("login_hint") == null && session.getClientNote("kc_action") == null
                && session.getClientNote("state") != null && session.getClientNote("code_challenge") != null;
        }

        private static void prepareForm(AuthenticationFlowContext context) {
            configureForm(context, context.getSession().getProvider(LoginFormsProvider.class));
        }

        private static LoginFormsProvider configureForm(AuthenticationFlowContext context, LoginFormsProvider form) {
            AuthenticationSessionModel session = context.getAuthenticationSession();
            URI callback = URI.create(session.getRedirectUri());
            String restart = callback.resolve("/admin/login") + "#restart=" +
                URLEncoder.encode(session.getClientNote("state"), StandardCharsets.UTF_8);
            return form.setAttribute("platformLogin", true)
                .setAttribute("platformLoginEntry", restart);
        }

        private static LoginFormsProvider loginForm(AuthenticationFlowContext context, String username) {
            MultivaluedMap<String, String> safeForm = new MultivaluedHashMap<>();
            safeForm.putSingle("username", username);
            return configureForm(context, context.form()).setFormData(safeForm);
        }

        private static void reject(AuthenticationFlowContext context, String username) {
            AuthenticatorUtils.dummyHash(context);
            context.clearUser();
            context.failureChallenge(AuthenticationFlowError.INVALID_CREDENTIALS,
                loginForm(context, username).setError(Messages.INVALID_USER).createLoginUsernamePassword());
        }

        private static UserModel findDirectoryUser(AuthenticationFlowContext context, String username) {
            return context.getRealm().isLoginWithEmailAllowed()
                ? KeycloakModelUtils.findUserByNameOrEmail(context.getSession(), context.getRealm(), username.trim())
                : context.getSession().users().getUserByUsername(context.getRealm(), username.trim());
        }

        private static List<Option> options(AuthenticationFlowContext context, String username) throws DirectoryUnavailable {
            if (username == null || username.isBlank() || username.length() > 128) return List.of();
            UserModel staff = findDirectoryUser(context, username);
            JsonNode matches = directory(context, Map.of("username", username, "address", context.getConnection().getRemoteAddr(),
                "staffSubject", staff == null ? "" : staff.getId()));
            List<Option> options = new ArrayList<>();
            for (JsonNode item : matches.path("classes")) {
                options.add(new Option(item.path("id").asText(), item.path("name").asText(), item.path("code").asText(),
                    item.path("binding").asText()));
            }
            if (staff != null && matches.path("staff").asBoolean()) options.addFirst(new Option(STAFF, "平台账号", "", staff.getId()));
            return options;
        }

        private static void rememberChoices(AuthenticationFlowContext context, String username, List<Option> options) throws DirectoryUnavailable {
            try {
                context.getAuthenticationSession().setAuthNote(CHOICES, JsonSerialization.writeValueAsString(new Snapshot(username, options)));
            } catch (IOException error) {
                throw new DirectoryUnavailable(503);
            }
        }

        private static Snapshot previousChoices(AuthenticationFlowContext context) throws DirectoryUnavailable {
            String snapshot = context.getAuthenticationSession().getAuthNote(CHOICES);
            if (snapshot == null) return null;
            try {
                return JsonSerialization.readValue(snapshot, Snapshot.class);
            } catch (IOException error) {
                throw new DirectoryUnavailable(503);
            }
        }

        private static JsonNode directory(AuthenticationFlowContext context, Map<String, String> input) throws DirectoryUnavailable {
            try {
                String base = context.getAuthenticatorConfig() == null
                    ? "http://api:3001" : context.getAuthenticatorConfig().getConfig().getOrDefault(API_URL, "http://api:3001");
                String secret = context.getAuthenticationSession().getClient().getSecret();
                if (secret == null || secret.isBlank()) throw new DirectoryUnavailable(503);
                HttpRequest request = HttpRequest.newBuilder(URI.create(base.replaceFirst("/+$", "") + "/auth/learners/keycloak-browser"))
                    .timeout(Duration.ofSeconds(5)).header("Authorization", "Bearer " + secret)
                    .header("Content-Type", "application/json").POST(HttpRequest.BodyPublishers.ofString(JsonSerialization.writeValueAsString(input)))
                    .build();
                HttpResponse<String> response = HTTP.send(request, HttpResponse.BodyHandlers.ofString());
                if (response.statusCode() != 200) throw new DirectoryUnavailable(response.statusCode());
                return JsonSerialization.readValue(response.body(), JsonNode.class);
            } catch (InterruptedException error) {
                Thread.currentThread().interrupt();
                throw new DirectoryUnavailable(503);
            } catch (IOException | IllegalArgumentException error) {
                throw new DirectoryUnavailable(503);
            }
        }
    }

    record Snapshot(String username, List<Option> options) {}

    record Option(String id, String name, String code, String binding) {
        Map<String, String> label() {
            return Map.of("id", id, "name", name, "code", code);
        }
    }

    private static final class DirectoryUnavailable extends Exception {
        private final int status;

        DirectoryUnavailable(int status) {
            this.status = status;
        }
    }
}
