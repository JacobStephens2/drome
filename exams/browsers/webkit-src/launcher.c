/* Minimal WebKitGTK shell for WebKitWebDriver. Unlike MiniBrowser --automation (always
 * ephemeral) it keeps website data in --profile, and can inject a document-start script. */
#include <webkit2/webkit2.h>

static gchar *profile, *init_file, *proxy, *features;
static gint width = 390, height = 844;
static GOptionEntry entries[] = {
  {"profile", 0, 0, G_OPTION_ARG_FILENAME, &profile, "website data directory", NULL},
  {"init-script", 0, 0, G_OPTION_ARG_FILENAME, &init_file, "document-start script file", NULL},
  {"proxy", 0, 0, G_OPTION_ARG_STRING, &proxy, "proxy for ALL http(s), localhost included", NULL},
  {"features", 0, 0, G_OPTION_ARG_STRING, &features, "comma-separated WebKit features to enable", NULL},
  {"width", 0, 0, G_OPTION_ARG_INT, &width, NULL, NULL},
  {"height", 0, 0, G_OPTION_ARG_INT, &height, NULL, NULL},
  {NULL}};

static WebKitUserContentManager *ucm;
static WebKitSettings *settings;

static void on_close(WebKitWebView *v, gpointer win) { gtk_widget_destroy(GTK_WIDGET(win)); }

/* No window manager runs under Xvfb, so take the X focus ourselves: document.hasFocus() needs it. */
static gboolean on_map(GtkWidget *win, GdkEvent *e, gpointer v) {
  gdk_window_focus(gtk_widget_get_window(win), GDK_CURRENT_TIME);
  return FALSE;
}

/* window.open() and WebDriver "new window" both land here, with their own window. */
static WebKitWebView *new_view(WebKitWebContext *ctx, WebKitWebView *related) {
  WebKitWebView *v = related
    ? g_object_new(WEBKIT_TYPE_WEB_VIEW, "related-view", related, "settings", settings,
                   "user-content-manager", ucm, NULL)
    : g_object_new(WEBKIT_TYPE_WEB_VIEW, "web-context", ctx, "settings", settings,
                   "user-content-manager", ucm, "is-controlled-by-automation", TRUE, NULL);
  GtkWidget *win = gtk_window_new(GTK_WINDOW_TOPLEVEL);
  gtk_window_set_decorated(GTK_WINDOW(win), FALSE);
  gtk_window_set_default_size(GTK_WINDOW(win), width, height);
  gtk_container_add(GTK_CONTAINER(win), GTK_WIDGET(v));
  g_signal_connect(v, "close", G_CALLBACK(on_close), win);
  g_signal_connect(win, "map-event", G_CALLBACK(on_map), NULL);
  gtk_widget_show_all(win);
  gtk_widget_grab_focus(GTK_WIDGET(v));
  return v;
}

static GtkWidget *on_create(WebKitWebView *v, WebKitNavigationAction *a, gpointer ctx) {
  return GTK_WIDGET(new_view(ctx, v));
}

static WebKitWebView *on_create_automation_view(WebKitAutomationSession *s, WebKitWebContext *ctx) {
  WebKitWebView *v = new_view(ctx, NULL);
  g_signal_connect(v, "create", G_CALLBACK(on_create), ctx);
  return v;
}

static void on_automation(WebKitWebContext *ctx, WebKitAutomationSession *s, gpointer d) {
  WebKitApplicationInfo *info = webkit_application_info_new();
  webkit_application_info_set_name(info, "wk-launcher");
  webkit_application_info_set_version(info, webkit_get_major_version(), webkit_get_minor_version(),
                                      webkit_get_micro_version());
  webkit_automation_session_set_application_info(s, info);
  webkit_application_info_unref(info);
  g_signal_connect(s, "create-web-view", G_CALLBACK(on_create_automation_view), ctx);
}

int main(int argc, char **argv) {
  GError *err = NULL;
  if (!gtk_init_with_args(&argc, &argv, NULL, entries, NULL, &err) || !profile)
    g_error("bad arguments: %s", err ? err->message : "--profile is required");

  gchar *cache = g_build_filename(profile, "cache", NULL), *data = g_build_filename(profile, "data", NULL);
  WebKitWebsiteDataManager *dm = webkit_website_data_manager_new(
      "base-data-directory", data, "base-cache-directory", cache, NULL);
  if (proxy) {
    WebKitNetworkProxySettings *p = webkit_network_proxy_settings_new(proxy, NULL);
    webkit_website_data_manager_set_network_proxy_settings(dm, WEBKIT_NETWORK_PROXY_MODE_CUSTOM, p);
    webkit_network_proxy_settings_free(p);
  }
  WebKitWebContext *ctx = webkit_web_context_new_with_website_data_manager(dm);
  webkit_web_context_set_automation_allowed(ctx, TRUE);
  g_signal_connect(ctx, "automation-started", G_CALLBACK(on_automation), NULL);

  ucm = webkit_user_content_manager_new();
  if (init_file) {
    gchar *src;
    if (!g_file_get_contents(init_file, &src, NULL, &err)) g_error("%s", err->message);
    webkit_user_content_manager_add_script(ucm, webkit_user_script_new(
        src, WEBKIT_USER_CONTENT_INJECT_ALL_FRAMES, WEBKIT_USER_SCRIPT_INJECT_AT_DOCUMENT_START, NULL, NULL));
    g_free(src);
  }
  settings = webkit_settings_new_with_settings(
      "enable-write-console-messages-to-stdout", TRUE, "enable-developer-extras", TRUE,
      "hardware-acceleration-policy", WEBKIT_HARDWARE_ACCELERATION_POLICY_NEVER, NULL);
  if (features) {
    gchar **want = g_strsplit(features, ",", -1);
    WebKitFeatureList *all = webkit_settings_get_all_features();
    for (gchar **w = want; *w; w++) {
      gboolean found = FALSE;
      for (gsize i = 0; i < webkit_feature_list_get_length(all); i++) {
        WebKitFeature *f = webkit_feature_list_get(all, i);
        if (g_str_equal(webkit_feature_get_identifier(f), *w)) {
          webkit_settings_set_feature_enabled(settings, f, TRUE); found = TRUE;
        }
      }
      if (!found) g_error("unknown WebKit feature %s", *w);
    }
    webkit_feature_list_unref(all); g_strfreev(want);
  }
  gtk_main();
  return 0;
}
