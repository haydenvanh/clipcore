"use client";

import { useState } from "react";

/** Google profile photo, falling back to an initial when it doesn't load. */
export default function Avatar({ image, name }) {
  const [broken, setBroken] = useState(false);

  if (!image || broken) {
    return (
      <span aria-hidden className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-white/15 text-xs font-semibold">
        {(name || "?").charAt(0).toUpperCase()}
      </span>
    );
  }
  return (
    // A plain <img> avoids configuring remote image domains.
    // eslint-disable-next-line @next/next/no-img-element
    <img src={image} alt="" width={28} height={28} referrerPolicy="no-referrer" onError={() => setBroken(true)} className="h-7 w-7 rounded-full" />
  );
}
