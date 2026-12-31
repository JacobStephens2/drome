/* GIO module: a GNetworkMonitor whose state is a file ($DRIVE_NET_FILE, "0" = offline).
 * WebKitGTK derives navigator.onLine and online/offline events from GNetworkMonitor. */
#include <gio/gio.h>

typedef struct { GObject parent; gboolean up; GFileMonitor *mon; } FileMon;
typedef struct { GObjectClass parent; } FileMonClass;
enum { P0, P_AVAILABLE, P_METERED, P_CONNECTIVITY };

static gboolean read_state(void) {
  const char *f = g_getenv("DRIVE_NET_FILE"); gchar *s = NULL; gboolean up = TRUE;
  if (f && g_file_get_contents(f, &s, NULL, NULL)) { up = s[0] != '0'; g_free(s); }
  return up;
}
static gboolean can_reach(GNetworkMonitor *m, GSocketConnectable *c, GCancellable *x, GError **e) {
  if (((FileMon *)m)->up) return TRUE;
  g_set_error(e, G_IO_ERROR, G_IO_ERROR_NETWORK_UNREACHABLE, "offline"); return FALSE;
}
static void can_reach_async(GNetworkMonitor *m, GSocketConnectable *c, GCancellable *x, GAsyncReadyCallback cb, gpointer d) {
  GTask *t = g_task_new(m, x, cb, d); GError *e = NULL;
  if (can_reach(m, c, x, &e)) g_task_return_boolean(t, TRUE); else g_task_return_error(t, e);
  g_object_unref(t);
}
static gboolean can_reach_finish(GNetworkMonitor *m, GAsyncResult *r, GError **e) { return g_task_propagate_boolean(G_TASK(r), e); }
static void iface(GNetworkMonitorInterface *i) { i->can_reach = can_reach; i->can_reach_async = can_reach_async; i->can_reach_finish = can_reach_finish; }
static gboolean initable(GInitable *i, GCancellable *c, GError **e) { return TRUE; }
static void initable_iface(GInitableIface *i) { i->init = initable; }

G_DEFINE_DYNAMIC_TYPE_EXTENDED(FileMon, file_mon, G_TYPE_OBJECT, 0,
  G_IMPLEMENT_INTERFACE_DYNAMIC(G_TYPE_INITABLE, initable_iface)
  G_IMPLEMENT_INTERFACE_DYNAMIC(G_TYPE_NETWORK_MONITOR, iface))

static void changed(GFileMonitor *f, GFile *a, GFile *b, GFileMonitorEvent ev, gpointer p) {
  FileMon *m = p; gboolean up = read_state();
  if (up == m->up) return;
  m->up = up;
  g_object_notify(p, "network-available"); g_object_notify(p, "connectivity");
  g_signal_emit_by_name(p, "network-changed", up);
}
static void file_mon_init(FileMon *m) {
  m->up = read_state();
  const char *f = g_getenv("DRIVE_NET_FILE"); if (!f) return;
  GFile *g = g_file_new_for_path(f);
  m->mon = g_file_monitor_file(g, G_FILE_MONITOR_NONE, NULL, NULL); g_object_unref(g);
  if (m->mon) { g_file_monitor_set_rate_limit(m->mon, 0); g_signal_connect(m->mon, "changed", G_CALLBACK(changed), m); }
}
static void get(GObject *o, guint id, GValue *v, GParamSpec *p) {
  gboolean up = ((FileMon *)o)->up;
  if (id == P_AVAILABLE) g_value_set_boolean(v, up);
  else if (id == P_METERED) g_value_set_boolean(v, FALSE);
  else g_value_set_enum(v, up ? G_NETWORK_CONNECTIVITY_FULL : G_NETWORK_CONNECTIVITY_LOCAL);
}
static void file_mon_class_init(FileMonClass *k) {
  GObjectClass *o = G_OBJECT_CLASS(k); o->get_property = get;
  g_object_class_override_property(o, P_AVAILABLE, "network-available");
  g_object_class_override_property(o, P_METERED, "network-metered");
  g_object_class_override_property(o, P_CONNECTIVITY, "connectivity");
}
static void file_mon_class_finalize(FileMonClass *k) {}

void g_io_module_load(GIOModule *m) {
  g_type_module_use(G_TYPE_MODULE(m));
  file_mon_register_type(G_TYPE_MODULE(m));
  g_io_extension_point_implement(G_NETWORK_MONITOR_EXTENSION_POINT_NAME, file_mon_get_type(), "drivefile", 1000);
}
void g_io_module_unload(GIOModule *m) {}
char **g_io_module_query(void) { char *e[] = {G_NETWORK_MONITOR_EXTENSION_POINT_NAME, NULL}; return g_strdupv(e); }
