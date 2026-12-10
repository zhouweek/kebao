export default defineAppConfig({
  lazyCodeLoading: "requiredComponents",
  pages: [
    "pages/identity/index",
    "pages/parent/index",
    "pages/teacher/index",
    "pages/teacher-create/index",
    "pages/session/index",
    "pages/roster/index",
    "pages/notifications/index",
  ],
  window: {
    navigationBarTitleText: "课宝",
    navigationBarBackgroundColor: "#2563eb",
    navigationBarTextStyle: "white",
    backgroundColor: "#f4f7fb",
  },
});
