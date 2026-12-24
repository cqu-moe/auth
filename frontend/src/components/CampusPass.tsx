import { useState } from "react";
import { Button } from "@cqu-moe/ui";
import { Fingerprint, ShieldCheck } from "lucide-react";
import BrandLogo from "./BrandLogo";

const services = [
  {
    name: "课表",
    subtitle: "将课表同步到日历",
    note: "需要绑定学校账号",
  },
  {
    name: "快捷登录",
    subtitle: "用浏览器插件登录学校网站",
    note: "需开通快捷登录权限",
  },
  {
    name: "账号安全",
    subtitle: "查看登录设备和安全记录",
    note: "在账号设置中打开「安全」",
  },
];

export default function CampusPass() {
  const [selected, setSelected] = useState(0);
  return (
    <div className="access-scene">
      <div className="orbit-line orbit-one" aria-hidden="true" />
      <div className="orbit-line orbit-two" aria-hidden="true" />
      <span className="scene-label" aria-hidden="true">
        CAMPUS, CONNECTED.
      </span>
      <div
        className="access-card"
        role="img"
        aria-label="CQU Moe 校园通行证：一个账号，按需连接"
      >
        <div className="card-top">
          <span>CQU MOE / ACCESS</span>
          <BrandLogo />
        </div>
        <div className="card-center">
          <BrandLogo />
          <div>
            <span>你的校园通行证</span>
            <strong>你好，同学。</strong>
          </div>
        </div>
        <div className="card-rule" />
        <div className="card-bottom">
          <span>一个账号 · 按需连接</span>
          <Fingerprint size={34} aria-hidden="true" />
        </div>
      </div>
      <div className="service-stamp" aria-hidden="true">
        <ShieldCheck size={22} />
        <span>
          <strong>授权前可查看权限</strong>
        </span>
      </div>
      <div className="card-explorer">
        <div className="service-tabs" role="group" aria-label="了解服务">
          {services.map((service, index) => (
            <Button
              key={service.name}
              variant="ghost"
              aria-pressed={index === selected}
              onClick={() => setSelected(index)}
            >
              {service.name}
            </Button>
          ))}
        </div>
        <div className="service-detail" aria-live="polite" aria-atomic="true">
          {services.map((service, index) => (
            <div
              className="service-detail-copy"
              key={service.name}
              aria-hidden={index !== selected}
            >
              <span>{service.subtitle}</span>
              <small>{service.note}</small>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
