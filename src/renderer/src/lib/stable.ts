import { useCallback, useLayoutEffect, useRef } from "react";

/**
 * Função de identidade fixa que chama sempre a versão mais nova. Os painéis da venda são memorizados: com funções novas a
 * cada desenho eles redesenhariam a cada tecla do campo de leitura (o leitor de código manda ~13 teclas por produto).
 */
export function useStable<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const latest = useRef(fn);
  useLayoutEffect(() => { latest.current = fn; });
  return useCallback((...args: A) => latest.current(...args), []);
}
