import { useEffect, useState } from "react";

interface LeadAvatarProps {
  name: string;
  avatarUrl?: string | null;
  size?: "sm" | "md";
}

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "WA";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
}

export function LeadAvatar({ name, avatarUrl, size = "md" }: LeadAvatarProps) {
  const [imgError, setImgError] = useState(false);

  useEffect(() => {
    setImgError(false);
  }, [avatarUrl]);

  const sizeClass = size === "sm" ? "h-8 w-8 text-[11px]" : "h-10 w-10 text-xs";

  if (avatarUrl && !imgError) {
    return (
      <img
        src={avatarUrl}
        alt={name}
        onError={() => setImgError(true)}
        className={`shrink-0 rounded-full border border-zinc-200/80 object-cover ${sizeClass}`}
      />
    );
  }

  return (
    <div
      className={`flex shrink-0 items-center justify-center rounded-full bg-zinc-100 font-bold text-zinc-700 ${sizeClass}`}
    >
      {getInitials(name)}
    </div>
  );
}
