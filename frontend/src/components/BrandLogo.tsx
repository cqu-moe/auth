import { useTheme } from "@cqu-moe/ui";

export default function BrandLogo() {
  const { resolvedTheme } = useTheme();
  const src = resolvedTheme === "dark" ? "/brand/logo-dark.svg" : "/brand/logo.svg";
  return (
    <span className="brand-logo" aria-hidden="true">
      <img src={src} alt="" width={32} height={32} />
    </span>
  );
}
