import { Button, Checkbox, Input, Label, Picker, Text, View } from "@tarojs/components";
import Taro, { useDidShow } from "@tarojs/taro";
import { useState } from "react";
import {
  loginWithWechat,
  loginWithWechatDemo,
  type LoginUser,
} from "../../api/auth";
import { getErrorMessage } from "../../api/client";
import {
  clearRememberedLogin,
  getIdentity,
  getRememberedLogin,
  saveIdentity,
  saveRememberedLogin,
  type Identity,
} from "../../store/session";

const IDENTITIES: Identity[] = [
  { role: "parent", id: "student-1", name: "林小满家长" },
  { role: "teacher", id: "teacher-1", name: "王老师" },
];
const DEMO_ACCOUNTS = [
  { phone: "13800001099", label: "13800001099（演示家长）" },
  { phone: "13800002099", label: "13800002099（演示老师）" },
];

function phoneAuthorizationError(detail: {
  errMsg?: string;
  errno?: number;
}): string {
  if (detail.errno === 1400001) {
    return "手机号验证额度不足，请在微信公众平台购买资源包后重试";
  }
  if (
    detail.errMsg?.toLowerCase().includes("deny") ||
    detail.errMsg?.toLowerCase().includes("cancel")
  ) {
    return "你已取消手机号授权，请重新点击并同意授权";
  }
  const errorCode = detail.errno === undefined ? "" : `，错误码 ${detail.errno}`;
  return `微信未返回手机号授权码${errorCode}。请确认小程序为已认证的非个人主体，且手机号验证额度可用`;
}

export default function IdentityPage() {
  const [current, setCurrent] = useState<Identity | undefined>();
  const [organizationCode, setOrganizationCode] = useState(
    process.env.TARO_APP_WECHAT_DEMO_PHONE_LOGIN_ENABLED === "true" ? "DEMO" : "",
  );
  const [phone, setPhone] = useState(DEMO_ACCOUNTS[0]!.phone);
  const [rememberLogin, setRememberLogin] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const developmentIdentityEnabled =
    process.env.TARO_APP_DEV_IDENTITY_ENABLED === "true";
  const demoPhoneLoginEnabled =
    process.env.TARO_APP_WECHAT_DEMO_PHONE_LOGIN_ENABLED === "true";

  useDidShow(() => {
    setCurrent(getIdentity());
    const remembered = getRememberedLogin();
    if (demoPhoneLoginEnabled) {
      setOrganizationCode("DEMO");
      setPhone(DEMO_ACCOUNTS.find((account) => account.phone === remembered?.phone)?.phone ?? DEMO_ACCOUNTS[0]!.phone);
      setRememberLogin(Boolean(remembered));
    } else if (remembered) {
      setOrganizationCode(remembered.organizationCode);
      setPhone(remembered.phone);
      setRememberLogin(true);
    } else {
      setOrganizationCode("");
      setPhone("");
      setRememberLogin(false);
    }
  });

  const choose = (identity: Identity) => {
    saveIdentity(identity);
    setCurrent(identity);
    Taro.navigateTo({
      url: identity.role === "parent" ? "/pages/parent/index" : "/pages/teacher/index",
    });
  };

  const completeLogin = async (
    loginAction: () => Promise<LoginUser>,
    remember?: { organizationCode: string; phone: string },
  ) => {
    setSubmitting(true);
    setError("");
    try {
      const user = await loginAction();
      const identity: Identity = {
        id: user.id,
        name: user.name,
        role: user.role === "TEACHER" ? "teacher" : "parent",
      };
      setCurrent(identity);
      if (rememberLogin && remember) {
        saveRememberedLogin(remember);
      } else {
        clearRememberedLogin();
      }
      await Taro.navigateTo({
        url: identity.role === "parent" ? "/pages/parent/index" : "/pages/teacher/index",
      });
    } catch (loginError) {
      setError(getErrorMessage(loginError));
    } finally {
      setSubmitting(false);
    }
  };

  const login = (phoneCode: string) =>
    completeLogin(() => loginWithWechat(organizationCode.trim(), phoneCode));

  const loginDemo = () => {
    if (!/^1\d{10}$/.test(phone.trim())) {
      setError("请输入后台预留的 11 位手机号");
      return;
    }
    const normalizedOrganizationCode = organizationCode.trim();
    const normalizedPhone = phone.trim();
    void completeLogin(
      () => loginWithWechatDemo(normalizedOrganizationCode, normalizedPhone),
      {
        organizationCode: normalizedOrganizationCode,
        phone: normalizedPhone,
      },
    );
  };

  return (
    <View className="page">
      <View className="hero">
        <Text className="hero-title">你好，欢迎使用课宝</Text>
        <Text className="hero-subtitle">
          {demoPhoneLoginEnabled
            ? "选择演示身份，一键体验家长端或老师端"
            : "使用微信授权手机号安全登录"}
        </Text>
      </View>

      <View className="card">
        <View className="form-field">
          <Text className="title">机构编码</Text>
          {demoPhoneLoginEnabled ? <Text>DEMO（默认演示机构）</Text> : <Input
            maxlength={64}
            placeholder="请输入所在机构编码"
            value={organizationCode}
            onInput={(event) => setOrganizationCode(event.detail.value)}
          />}
        </View>
        {demoPhoneLoginEnabled ? (
          <View className="form-field">
            <Text className="title">手机号</Text>
            <Picker
              mode="selector"
              range={DEMO_ACCOUNTS.map((account) => account.label)}
              value={Math.max(0, DEMO_ACCOUNTS.findIndex((account) => account.phone === phone))}
              onChange={(event) => {
                setPhone(DEMO_ACCOUNTS[Number(event.detail.value)]!.phone);
                setError("");
              }}
            >
              <View className="demo-account-selector">
                <Text>{DEMO_ACCOUNTS.find((account) => account.phone === phone)?.label}</Text>
                <Text> ▾</Text>
              </View>
            </Picker>
          </View>
        ) : null}
        {demoPhoneLoginEnabled ? (
          <Label className="remember-login">
            <Checkbox
              value="remember"
              checked={rememberLogin}
              onChange={(event) => {
                const checked = event.detail.value.length > 0;
                setRememberLogin(checked);
                if (!checked) clearRememberedLogin();
              }}
            />
            <Text>记住登录信息</Text>
          </Label>
        ) : null}
        {error ? <Text className="muted">{error}</Text> : null}
        {demoPhoneLoginEnabled ? (
          <Button
            className="primary"
            disabled={
              submitting ||
              organizationCode.trim().length === 0 ||
              phone.trim().length === 0
            }
            onClick={loginDemo}
          >
            {submitting ? "登录中…" : "进入演示"}
          </Button>
        ) : (
          <Button
            className="primary"
            disabled={submitting || organizationCode.trim().length === 0}
            openType="getPhoneNumber"
            onGetPhoneNumber={(event) => {
              const detail = event.detail as {
                code?: string;
                errMsg?: string;
                errno?: number;
              };
              const phoneCode = detail.code;
              if (!phoneCode) {
                console.error("微信手机号授权失败", {
                  errMsg: detail.errMsg,
                  errno: detail.errno,
                });
                setError(phoneAuthorizationError(detail));
                return;
              }
              void login(phoneCode);
            }}
          >
            {submitting ? "登录中…" : "微信登录"}
          </Button>
        )}
        {demoPhoneLoginEnabled ? (
          <Text className="muted">
            无需输入信息。家长可为演示学员预约书法、钢琴课程；老师可查看课表和签到。返回本页可切换身份，演示数据为共享数据。
          </Text>
        ) : null}
      </View>

      {developmentIdentityEnabled ? (
        <View className="card">
          <Text className="title">开发身份模式</Text>
          <Text className="muted">仅在显式启用 TARO_APP_DEV_IDENTITY_ENABLED 时显示。</Text>
          <Button className="primary" onClick={() => choose(IDENTITIES[0]!)}>
            进入家长端
          </Button>
          <Button className="primary" onClick={() => choose(IDENTITIES[1]!)}>
            进入老师端
          </Button>
        </View>
      ) : null}

      {current ? (
        <Text className="muted">上次使用：{current.name}</Text>
      ) : null}
    </View>
  );
}
