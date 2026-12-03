import { useEffect, useRef } from "react";

export function useMountEffect(effect: () => void | (() => void)): void {
  const mountEffect = useRef(effect);
  useEffect(() => mountEffect.current(), []);
}
