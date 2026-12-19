import assert from "node:assert/strict";
import { test } from "node:test";

import { autostartEntry, HIDDEN_FLAG, pendingLabel } from "../src/main/trayText.ts";

test("bandeja: o texto do que falta enviar", () => {
  assert.equal(pendingLabel(null), "Nenhuma loja aberta");
  assert.equal(pendingLabel(0), "Tudo enviado ao StarChef");
  assert.equal(pendingLabel(1), "1 envio pendente");
  assert.equal(pendingLabel(7), "7 envios pendentes");
});

test("Linux: o início automático abre escondido, com o caminho entre aspas quando tem espaço", () => {
  assert.match(autostartEntry("/opt/StarChef Desktop/starchef-desktop"), new RegExp(`^Exec="/opt/StarChef Desktop/starchef-desktop" ${HIDDEN_FLAG}$`, "m"));
  assert.match(autostartEntry("/home/caixa/StarChef/starchef-desktop"), new RegExp(`^Exec=/home/caixa/StarChef/starchef-desktop ${HIDDEN_FLAG}$`, "m"));
  assert.match(autostartEntry("/x"), /^Type=Application$/m);
});
