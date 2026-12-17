ARG KEYCLOAK_BASE_IMAGE=quay.io/keycloak/keycloak:26.8.2
ARG JDK_BASE_IMAGE=eclipse-temurin:21-jdk
FROM ${KEYCLOAK_BASE_IMAGE} AS keycloak
FROM ${JDK_BASE_IMAGE} AS build
WORKDIR /build
COPY --from=keycloak /opt/keycloak/lib/lib/main/ /build/lib/
COPY browser-login/ /build/browser-login/
RUN mkdir -p classes/META-INF/services \
    && javac --release 21 -cp 'lib/*' -d classes browser-login/src/*.java \
    && cp browser-login/services/* classes/META-INF/services/ \
    && cp browser-login/beans.xml classes/META-INF/beans.xml \
    && jar --create --file platform-browser-login.jar -C classes .

FROM ${KEYCLOAK_BASE_IMAGE}
COPY --chown=1000:0 themes/ /opt/keycloak/themes/
COPY --from=build --chown=1000:0 /build/platform-browser-login.jar /opt/keycloak/providers/
