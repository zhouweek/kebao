import { Button, Picker, Text, View } from "@tarojs/components";
import Taro, { useDidShow, usePullDownRefresh } from "@tarojs/taro";
import { useCallback, useMemo, useState } from "react";
import {
  bookSession,
  cancelBooking as cancelBookingRequest,
  listGuardianStudents,
  listSessions,
} from "../../api/scheduling";
import type { CourseSession, GuardianStudent } from "../../api/types";
import { getErrorMessage } from "../../api/client";
import {
  getSavedBookings,
  markBookingCancelled,
  saveBooking,
  type SavedBooking,
} from "../../store/session";
import {
  canCancelBooking,
  buildMonthCalendar,
  formatSessionTime,
  getBookingAvailability,
  toLocalDateKey,
} from "../../utils/session";

type Tab = "available" | "mine";
type CourseView = "list" | "calendar";
const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"];

export default function ParentPage() {
  const [tab, setTab] = useState<Tab>("available");
  const [courseView, setCourseView] = useState<CourseView>("list");
  const [calendarMonth, setCalendarMonth] = useState(
    () => new Date(new Date().getFullYear(), new Date().getMonth(), 1),
  );
  const [selectedDateKey, setSelectedDateKey] = useState(() =>
    toLocalDateKey(new Date()),
  );
  const [sessions, setSessions] = useState<CourseSession[]>([]);
  const [students, setStudents] = useState<GuardianStudent[]>([]);
  const [selectedStudentId, setSelectedStudentId] = useState("");
  const [bookings, setBookings] = useState<SavedBooking[]>([]);
  const [loading, setLoading] = useState(true);
  const [pendingId, setPendingId] = useState<string>();
  const selectedStudent = students.find(
    (student) => student.id === selectedStudentId,
  );
  const selectedStudentBookings = bookings.filter(
    (item) => item.booking.studentId === selectedStudentId,
  );
  const sessionsByDate = useMemo(() => {
    const grouped = new Map<string, CourseSession[]>();
    sessions.forEach((session) => {
      const key = toLocalDateKey(session.startsAt);
      grouped.set(key, [...(grouped.get(key) ?? []), session]);
    });
    return grouped;
  }, [sessions]);
  const calendarDays = useMemo(
    () => buildMonthCalendar(calendarMonth),
    [calendarMonth],
  );
  const selectedDateSessions = sessionsByDate.get(selectedDateKey) ?? [];
  const selectedDate = new Date(`${selectedDateKey}T00:00:00`);
  const selectedDateLabel = `${selectedDate.getMonth() + 1}月${selectedDate.getDate()}日`;

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [nextSessions, nextStudents] = await Promise.all([
        listSessions({ status: "PUBLISHED", from: new Date().toISOString() }),
        listGuardianStudents(),
      ]);
      setSessions(nextSessions);
      setStudents(nextStudents);
      setSelectedStudentId((current) =>
        nextStudents.some((student) => student.id === current)
          ? current
          : (nextStudents[0]?.id ?? ""),
      );
      setBookings(getSavedBookings());
    } catch (error) {
      await Taro.showToast({ title: getErrorMessage(error), icon: "none" });
    } finally {
      setLoading(false);
      Taro.stopPullDownRefresh();
    }
  }, []);

  useDidShow(() => {
    void load();
  });
  usePullDownRefresh(() => {
    void load();
  });

  const handleBook = async (session: CourseSession) => {
    if (pendingId) return;
    if (!selectedStudentId) {
      await Taro.showToast({
        title: "请联系机构绑定学生",
        icon: "none",
      });
      return;
    }
    setPendingId(session.id);
    try {
      const result = await bookSession(session.id, selectedStudentId);
      saveBooking({
        booking: result.booking,
        courseName: session.courseName,
        startsAt: session.startsAt,
        endsAt: session.endsAt,
        cancelDeadlineAt: session.cancelDeadlineAt,
        campusName: session.campusName,
        classroomName: session.classroomName,
      });
      await Taro.showToast({
        title: result.alreadyBooked ? "已预约过该课程" : "预约成功",
        icon: "success",
      });
      await load();
    } catch (error) {
      await Taro.showToast({ title: getErrorMessage(error), icon: "none" });
    } finally {
      setPendingId(undefined);
    }
  };

  const handleCancel = async (item: SavedBooking) => {
    const confirmed = await Taro.showModal({
      title: "取消预约",
      content: "取消后名额会立即释放，确定继续吗？",
      confirmText: "确认取消",
      confirmColor: "#b42318",
    });
    if (!confirmed.confirm) return;
    setPendingId(item.booking.id);
    try {
      await cancelBookingRequest(item.booking.id);
      markBookingCancelled(item.booking.id);
      setBookings(getSavedBookings());
      await Taro.showToast({ title: "预约已取消", icon: "success" });
    } catch (error) {
      await Taro.showToast({ title: getErrorMessage(error), icon: "none" });
    } finally {
      setPendingId(undefined);
    }
  };

  const selectToday = () => {
    const today = new Date();
    setCalendarMonth(new Date(today.getFullYear(), today.getMonth(), 1));
    setSelectedDateKey(toLocalDateKey(today));
  };

  const moveMonth = (offset: -1 | 1) => {
    const next = new Date(
      calendarMonth.getFullYear(),
      calendarMonth.getMonth() + offset,
      1,
    );
    setCalendarMonth(next);
    setSelectedDateKey(toLocalDateKey(next));
  };

  const renderSessionCard = (session: CourseSession, compact = false) => {
    const availability = getBookingAvailability(session);
    return (
      <View className={`card ${compact ? "calendar-session-card" : ""}`} key={session.id}>
        <View className="row">
          <Text className="title">{session.courseName}</Text>
          <Text className={`tag ${availability.enabled ? "" : "danger"}`}>
            {availability.label}
          </Text>
        </View>
        <Text className="muted">
          {formatSessionTime(session.startsAt, session.endsAt)}
        </Text>
        <Text className="muted">
          {session.campusName} · {session.classroomName || "教室待定"} ·{" "}
          {session.teacherName}
        </Text>
        <View className={compact ? "calendar-session-actions" : ""}>
          <Button
            className="primary"
            disabled={
              !availability.enabled ||
              !selectedStudentId ||
              pendingId === session.id
            }
            loading={pendingId === session.id}
            onClick={() => void handleBook(session)}
          >
            {availability.enabled ? "立即预约" : availability.label}
          </Button>
          <Button
            className="secondary"
            onClick={() =>
              Taro.navigateTo({
                url: `/pages/session/index?sessionId=${encodeURIComponent(
                  session.id,
                )}`,
              })
            }
          >
            查看详情
          </Button>
        </View>
      </View>
    );
  };

  return (
    <View className="page">
      <View className="hero">
        <View className="row">
          <View>
            <Text className="hero-title">课程预约</Text>
            <Text className="hero-subtitle">
              当前学生：{selectedStudent?.name ?? "尚未绑定"}
            </Text>
          </View>
          <Text
            className="hero-link"
            onClick={() => Taro.navigateTo({ url: "/pages/notifications/index" })}
          >
            通知
          </Text>
        </View>
      </View>
      {!loading && students.length === 0 ? (
        <View className="card">
          <Text className="title">尚未绑定学生</Text>
          <Text className="muted">
            请联系机构管理员，在学生管理中绑定当前家长后再预约。
          </Text>
        </View>
      ) : null}
      {students.length > 1 ? (
        <Picker
          mode="selector"
          range={students.map((student) => student.name)}
          value={Math.max(
            0,
            students.findIndex((student) => student.id === selectedStudentId),
          )}
          onChange={(event) => {
            const next = students[Number(event.detail.value)];
            if (next) setSelectedStudentId(next.id);
          }}
        >
          <View className="status-filter">
            切换学生：{selectedStudent?.name ?? "请选择"}
          </View>
        </Picker>
      ) : null}
      <View className="tabs">
        <View
          className={`tab ${tab === "available" ? "active" : ""}`}
          onClick={() => setTab("available")}
        >
          可预约
        </View>
        <View
          className={`tab ${tab === "mine" ? "active" : ""}`}
          onClick={() => setTab("mine")}
        >
          我的课程
        </View>
      </View>

      {loading ? <View className="loading">正在加载课程…</View> : null}

      {!loading && tab === "available" ? (
        <View className="course-view-switch" aria-label="课程展示方式">
          <View
            className={`course-view-option ${courseView === "list" ? "active" : ""}`}
            onClick={() => setCourseView("list")}
          >
            <Text className="course-view-icon">☰</Text>
            <Text>列表</Text>
          </View>
          <View
            className={`course-view-option ${courseView === "calendar" ? "active" : ""}`}
            onClick={() => setCourseView("calendar")}
          >
            <Text className="course-view-icon">▦</Text>
            <Text>日历</Text>
          </View>
        </View>
      ) : null}

      {!loading && tab === "available" && sessions.length === 0 ? (
        <View className="empty">暂无可预约课程，下拉可刷新</View>
      ) : null}
      {!loading && tab === "available" && courseView === "list"
        ? sessions.map((session) => renderSessionCard(session))
        : null}
      {!loading && tab === "available" && courseView === "calendar" ? (
        <>
          <View className="calendar-panel">
            <View className="calendar-header">
              <Text className="calendar-arrow" onClick={() => moveMonth(-1)}>‹</Text>
              <View className="calendar-heading">
                <Text className="calendar-title">
                  {calendarMonth.getFullYear()}年{calendarMonth.getMonth() + 1}月
                </Text>
                <Text className="calendar-today" onClick={selectToday}>回到今天</Text>
              </View>
              <Text className="calendar-arrow" onClick={() => moveMonth(1)}>›</Text>
            </View>
            <View className="calendar-weekdays">
              {WEEKDAYS.map((weekday) => (
                <Text className="calendar-weekday" key={weekday}>{weekday}</Text>
              ))}
            </View>
            <View className="calendar-grid">
              {calendarDays.map((day) => {
                const daySessions = sessionsByDate.get(day.key) ?? [];
                const selected = day.key === selectedDateKey;
                return (
                  <View
                    className={[
                      "calendar-day",
                      day.inCurrentMonth ? "" : "outside",
                      day.isToday ? "today" : "",
                      selected ? "selected" : "",
                    ].filter(Boolean).join(" ")}
                    key={day.key}
                    onClick={() => setSelectedDateKey(day.key)}
                  >
                    <Text className="calendar-day-number">{day.day}</Text>
                    <View className="calendar-events">
                      {daySessions.slice(0, 3).map((session, index) => (
                        <View
                          className={`calendar-event tone-${index % 3}`}
                          key={session.id}
                        >
                          <Text>{session.courseName.slice(0, 2)}</Text>
                        </View>
                      ))}
                      {daySessions.length > 3 ? (
                        <Text className="calendar-more">+{daySessions.length - 3}</Text>
                      ) : null}
                    </View>
                  </View>
                );
              })}
            </View>
          </View>
          <View className="calendar-day-heading">
            <View>
              <Text className="title">{selectedDateLabel}</Text>
              <Text className="muted calendar-day-summary">
                {selectedDateSessions.length > 0
                  ? `共 ${selectedDateSessions.length} 节可预约课程`
                  : "当天暂无课程"}
              </Text>
            </View>
          </View>
          {selectedDateSessions.map((session) => renderSessionCard(session, true))}
        </>
      ) : null}

      {!loading && tab === "mine" && selectedStudentBookings.length === 0 ? (
        <View className="empty">还没有通过本设备预约的课程</View>
      ) : null}
      {!loading && tab === "mine"
        ? selectedStudentBookings.map((item) => {
            const active = item.booking.status === "CONFIRMED";
            const cancellable =
              active && canCancelBooking(item.cancelDeadlineAt);
            return (
              <View className="card" key={item.booking.id}>
                <View className="row">
                  <Text className="title">{item.courseName}</Text>
                  <Text className={`tag ${active ? "" : "danger"}`}>
                    {active ? "已预约" : "已取消"}
                  </Text>
                </View>
                <Text className="muted">
                  {formatSessionTime(item.startsAt, item.endsAt)}
                </Text>
                <Text className="muted">
                  {item.campusName} · {item.classroomName || "教室待定"}
                </Text>
                {cancellable ? (
                  <Button
                    className="danger-button"
                    loading={pendingId === item.booking.id}
                    disabled={Boolean(pendingId)}
                    onClick={() => void handleCancel(item)}
                  >
                    取消预约
                  </Button>
                ) : active ? (
                  <Button className="secondary" disabled>
                    已过自助取消时间，请联系机构
                  </Button>
                ) : null}
              </View>
            );
          })
        : null}
    </View>
  );
}
