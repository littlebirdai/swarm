import { AvatarImg } from "../lib/avatarCache";

export function CollabAvatar({
  name,
  image,
}: {
  name?: string;
  image?: string;
}) {
  const initial = (name || "?").trim().charAt(0).toUpperCase();
  return (
    <AvatarImg
      src={image}
      alt={name || ""}
      className="w-6 h-6 rounded-full shrink-0 object-cover"
      fallback={
        <div className="w-6 h-6 rounded-full shrink-0 grid place-items-center bg-sol-cyan/20 text-sol-cyan text-meta font-semibold">
          {initial}
        </div>
      }
    />
  );
}
