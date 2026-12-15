<#import "field.ftl" as field>
<#import "footer.ftl" as loginFooter>
<#macro username>
</#macro>

<#macro registrationLayout bodyClass="" displayInfo=false displayMessage=true displayRequiredFields=false subtitle="">
<!DOCTYPE html>
<html class="${properties.kcHtmlClass!}" lang="${lang}" data-platform-theme="kontur-paper"<#if realm.internationalizationEnabled> dir="${(locale.rtl)?then('rtl','ltr')}"</#if>>
<head>
    <meta charset="utf-8">
    <meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
    <meta name="robots" content="noindex, nofollow">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${msg("loginTitle",(realm.displayName!''))}</title>
    <link rel="icon" type="image/svg+xml" href="${url.resourcesPath}/img/platform-favicon.svg" />
    <script src="${url.resourcesPath}/js/platform-theme.js?v=4"></script>
    <#if properties.stylesCommon?has_content>
        <#list properties.stylesCommon?split(' ') as style>
            <link href="${url.resourcesCommonPath}/${style}" rel="stylesheet" />
        </#list>
    </#if>
    <#if properties.styles?has_content>
        <#list properties.styles?split(' ') as style>
            <link href="${url.resourcesPath}/${style}" rel="stylesheet" />
        </#list>
    </#if>
    <script type="module">
        import { startSessionPolling } from "${url.resourcesPath}/js/authChecker.js";
        startSessionPolling("${url.ssoLoginInOtherTabsUrl?no_esc}");
    </script>
    <#if authenticationSession??>
        <script type="module">
            import { checkAuthSession } from "${url.resourcesPath}/js/authChecker.js";
            checkAuthSession("${authenticationSession.authSessionIdHash}");
        </script>
    </#if>
</head>
<body id="keycloak-bg" class="${properties.kcBodyClass!}">
<div class="cr-login-shell">
  <div class="cr-login-wrap">
    <main class="cr-login-card">
      <header id="kc-header" class="cr-login-copy">
        <div class="cr-login-title-row">
          <img
            alt=""
            aria-hidden="true"
            class="cr-login-title-mark"
            height="31"
            src="${url.resourcesPath}/img/platform-mark.svg"
            width="31"
          />
          <h1 id="kc-page-title" class="cr-login-title"><#nested "header"></h1>
        </div>
        <#if subtitle?has_content><p class="cr-login-subtitle">${subtitle}</p></#if>
      </header>

      <div class="cr-login-body">
        <#if displayMessage && message?has_content && (message.type != 'warning' || !isAppInitiatedAction??)>
          <div class="cr-alert cr-alert-${(message.type = 'error')?then('danger', message.type)}" role="${(message.type = 'error')?then('alert', 'status')}">
              <span class="cr-alert-text">${kcSanitize(message.summary)?no_esc}</span>
          </div>
        </#if>

        <#nested "form">
        <#if (pageId!'') == 'error'>
          <div class="cr-login-info" id="platform-login-recovery" hidden>
            <a id="platform-restart-login">${msg("platformRestartLogin")}</a>
          </div>
          <script src="${url.resourcesPath}/js/platform-login.js?v=5" defer></script>
        </#if>

        <#if displayInfo>
          <div id="kc-info" class="cr-login-info">
            <div id="kc-info-wrapper">
                <#nested "info">
            </div>
          </div>
        </#if>
      </div>
    </main>

    <@loginFooter.content/>
  </div>
</div>
</body>
</html>
</#macro>
