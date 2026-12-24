import { Link } from "react-router-dom";
import { Button } from "@cqu-moe/ui";
import { ArrowRight, ArrowUpRight, ChevronDown, ChevronRight, KeyRound, Monitor, ShieldCheck } from "lucide-react";
import { authClient } from "../lib/auth-client";
import CampusPass from "../components/CampusPass";

export default function Home() {
  const { data: session } = authClient.useSession();
  return (
    <>
      <main id="main-content" tabIndex={-1}>
        <section className="passport-hero">
          <div className="passport-copy">
            <span className="eyebrow">
              <span className="tiny-line" />
              CQU MOE · 社区账号
            </span>
            <h1>
              校园很大，
              <br />
              一个账号<span className="blue-word">就够。</span>
            </h1>
            <p className="hero-description">
              用 CQU Moe 账号登录课表等校园应用。
              <br />
              需要学校身份时，再绑定学校账号。
            </p>
            <div className="hero-actions">
              <Button asChild size="lg" className="brand-action">
                <Link to={session ? "/settings" : "/login"}>
                  {session ? "进入账号设置" : "登录或注册"}
                  <ArrowRight aria-hidden="true" size={18} />
                </Link>
              </Button>
              {session ? (
                <Link className="text-link" to="/settings/cqu">管理学校账号</Link>
              ) : (
                <Link className="text-link" to="/recover">找回账号</Link>
              )}
            </div>
            <p className="hero-condition">CQU Moe 社区项目 · 非学校官方服务</p>
          </div>
          <div className="passport-art">
            <CampusPass />
          </div>
        </section>
        <div className="entry-guide" id="how">
          {session ? <AccountShortcuts /> : <GettingStarted />}
          <Help signedIn={Boolean(session)} />
        </div>
      </main>
      <footer className="entry-footer">
        <span>CQU Moe</span>
        <div className="footer-links">
          <a href="https://github.com/cqu-moe/auth" target="_blank" rel="noreferrer">
            GitHub <ArrowUpRight size={14} aria-hidden="true" />
          </a>
          <a href="https://github.com/cqu-moe/auth/issues" target="_blank" rel="noreferrer">
            问题反馈 <ArrowUpRight size={14} aria-hidden="true" />
          </a>
        </div>
      </footer>
    </>
  );
}

function GettingStarted() {
  return (
    <section aria-labelledby="guide-title">
      <h2 id="guide-title">初次使用</h2>
      <ol className="guide-steps">
        <li><span aria-hidden="true">01</span>
          <p>用邮箱<Link to="/register">创建账号<ArrowRight size={15} aria-hidden="true" /></Link></p>
        </li>
        <li><span aria-hidden="true">02</span>按应用提示绑定学校账号</li>
        <li><span aria-hidden="true">03</span>核对应用名称和权限，再确认授权</li>
      </ol>
    </section>
  );
}

function AccountShortcuts() {
  const shortcuts = [
    { label: "管理登录设备", to: "devices", icon: Monitor },
    { label: "设置登录密码", to: "password", icon: KeyRound },
    { label: "查看安全记录", to: "activity", icon: ShieldCheck },
  ];
  return (
    <nav aria-labelledby="shortcut-title" className="account-shortcuts">
      <h2 id="shortcut-title">常用操作</h2>
      {shortcuts.map(({ label, to, icon: Icon }) => (
        <Link key={to} to={`/settings/security/${to}`}>
          <Icon size={18} aria-hidden="true" />{label}<ChevronRight size={16} aria-hidden="true" />
        </Link>
      ))}
    </nav>
  );
}

function Help({ signedIn }: { signedIn: boolean }) {
  return (
    <section className="entry-faq" aria-labelledby="faq-title">
      <h2 id="faq-title">常见问题</h2>
      {signedIn ? (
        <details>
          <summary>如何退出其他设备？<ChevronDown size={18} aria-hidden="true" /></summary>
          <p>打开「管理登录设备」，核对浏览器和最近活动时间，再选择「退出此设备」。</p>
        </details>
      ) : (
        <details>
          <summary>注册时提示需要邀请码怎么办？<ChevronDown size={18} aria-hidden="true" /></summary>
          <p>请向邀请你使用 CQU Moe 的人索取 8 位邀请码。已有账号可以直接登录。</p>
        </details>
      )}
      <details>
        <summary>可以直接用学校账号登录吗？<ChevronDown size={18} aria-hidden="true" /></summary>
        <p>请先用注册邮箱或 Passkey 登录 CQU Moe。学校账号单独绑定，用于访问教务、图书馆等学校服务。</p>
      </details>
      <details>
        <summary>学校登录失效怎么办？<ChevronDown size={18} aria-hidden="true" /></summary>
        <p>在账号设置中打开「学校账号」，选择「重新登录学校账号」，输入当前的学校密码。这个操作不会修改学校密码。</p>
      </details>
    </section>
  );
}
