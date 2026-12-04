<#import "template.ftl" as layout>
<@layout.registrationLayout subtitle=msg("platformLoginHelp") displayMessage=!messagesPerField.existsError('username','password') displayInfo=realm.password && realm.registrationAllowed && !registrationDisabled??; section>
<!-- template: login.ftl -->

    <#if section = "header">
        登录综合靶场平台
    <#elseif section = "form">
        <div id="kc-form">
            <#if realm.password>
                <form id="kc-form-login" class="cr-login-form" action="${url.loginAction}" method="post"
                      <#if platformLoginEntry??>data-login-entry="${platformLoginEntry}"</#if>>
                    <#if !usernameHidden??>
                        <div class="cr-form-group">
                            <label class="cr-form-label" for="username">
                                <#if !realm.loginWithEmailAllowed>${msg("username")}<#elseif !realm.registrationEmailAsUsername>${msg("usernameOrEmail")}<#else>${msg("email")}</#if>
                            </label>
                            <input
                                id="username"
                                name="username"
                                type="text"
                                class="cr-form-input"
                                autocomplete="username"
                                autofocus
                                required
                                value="${login.username!''}"
                                aria-invalid="${messagesPerField.existsError('username','password')?c}"
                            />
                        </div>
                    </#if>

                    <div class="cr-form-group">
                        <label class="cr-form-label" for="password">${msg("password")}</label>
                        <input
                            id="password"
                            name="password"
                            type="password"
                            class="cr-form-input"
                            autocomplete="current-password"
                            required
                            aria-invalid="${messagesPerField.existsError('username','password')?c}"
                        />
                    </div>

                    <#if messagesPerField.existsError('username','password')>
                        <p class="cr-form-error">${kcSanitize(messagesPerField.getFirstError('username','password'))?no_esc}</p>
                    </#if>

                    <#if platformClassOptions??>
                        <fieldset class="cr-class-options">
                            <legend>选择登录班级</legend>
                            <#list platformClassOptions as option>
                                <label><input type="radio" name="platformClass" value="${option.id}" required />${option.name}<#if option.code?has_content> · ${option.code}</#if></label>
                            </#list>
                        </fieldset>
                    <#elseif platformLogin!false>
                        <input type="hidden" id="platform-class" name="platformClass" />
                    </#if>
                    <#if platformLogin!false><p class="cr-form-error" id="platform-login-error" role="alert" hidden></p></#if>
                    <input type="hidden" id="id-hidden-input" name="credentialId" <#if auth.selectedCredential?has_content>value="${auth.selectedCredential}"</#if>/>
                    <button class="cr-login-button" name="login" id="kc-login" type="submit">登录</button>
                </form>
                <#if (platformLogin!false) && !platformClassOptions??>
                    <dialog class="cr-login-card cr-class-dialog" id="platform-class-dialog" aria-labelledby="platform-class-title">
                        <h2 id="platform-class-title">选择登录班级</h2>
                        <form id="platform-class-form">
                            <fieldset class="cr-class-options" aria-label="登录班级"></fieldset>
                            <div class="cr-class-actions">
                                <button class="cr-login-button cr-login-secondary" type="button" id="platform-class-cancel">取消</button>
                                <button class="cr-login-button" type="submit">继续登录</button>
                            </div>
                        </form>
                    </dialog>
                </#if>
                <#if platformLogin!false>
                    <script src="${url.resourcesPath}/js/platform-login.js?v=5" defer></script>
                </#if>
            </#if>
        </div>
    <#elseif section = "info" >
        <#if realm.password && realm.registrationAllowed && !registrationDisabled??>
            <div id="kc-registration-container">
                <div id="kc-registration">
                    <span>${msg("noAccount")} <a href="${url.registrationUrl}">${msg("doRegister")}</a></span>
                </div>
            </div>
        </#if>
    <#elseif section = "socialProviders" >
    </#if>

</@layout.registrationLayout>
