import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { open } from "../src/main/database/index.ts";
import { dayDir, folderState, setFolder, syncFolder } from "../src/main/fiscal/folder.ts";

const key = (n: number) => String(n).padStart(44, "3");

test("XMLs gravados sozinhos em MMAAAA\\dia; contingência trocada pela autorizada; cancelamento ao lado; troca de pasta regrava", () => {
  const dir = mkdtempSync(join(tmpdir(), "starchef-xml-")), h = open(":memory:"), out = join(dir, "XMLs");
  try {
    h.raw.pragma("foreign_keys = OFF"); // só as notas interessam aqui
    const ins = h.raw.prepare("INSERT INTO fiscal_documents (id,sale_id,model,environment,series,number,cnf,snapshot,status,tp_emis,access_key,xml,message,attempts,issued_at,created_at,updated_at) VALUES (?,?,'65','2',1,?,'1','{}',?,'1',?,?,'',0,?,'t','t')");
    ins.run("a", "sa", 1, "contingency", key(1), "<pendente/>", new Date(2026, 10, 26, 9).toISOString());
    ins.run("b", "sb", 2, "authorized", key(2), "<b/>", new Date(2026, 10, 3, 12).toISOString());
    ins.run("c", "sc", 3, "rejected", key(3), "<c/>", new Date(2026, 10, 3).toISOString());
    ins.run("d", "sd", 4, "authorized", key(4), "<d/>", new Date(2026, 11, 1, 8).toISOString());
    h.raw.prepare("INSERT INTO fiscal_voids (id,environment,series,first,last,year,reason,status,xml,message,created_at,updated_at) VALUES ('v','2',1,7,9,26,'x','done','<inut/>','',?,?)").run(new Date(2026, 10, 26, 10).toISOString(), "t");

    assert.equal(syncFolder(h), 0, "sem pasta escolhida não grava nada");
    assert.equal(dayDir(new Date(2026, 10, 3, 12).toISOString()), join("112026", "3"));
    setFolder(h, out);
    assert.equal(syncFolder(h), 4);
    assert.deepEqual(readdirSync(out).sort(), ["112026", "122026"]);
    assert.deepEqual(readdirSync(join(out, "112026")).sort(), ["26", "3"]);
    assert.deepEqual(readdirSync(join(out, "112026", "26")).sort(), [`${key(1)}-nfe.xml`, "inutilizacao-2-1-7-9.xml"]);
    assert.deepEqual(readdirSync(join(out, "112026", "3")), [`${key(2)}-nfe.xml`], "recusada não entra");
    assert.ok(existsSync(join(out, "122026", "1", `${key(4)}-nfe.xml`)));
    assert.equal(syncFolder(h), 0, "não regrava o que já está lá");
    assert.deepEqual(folderState(h), { path: out, pending: 0, error: null });

    h.raw.prepare("UPDATE fiscal_documents SET status='authorized', xml='<autorizada/>' WHERE id='a'").run();
    h.raw.prepare("UPDATE fiscal_documents SET status='cancelled', cancel_xml='<canc/>' WHERE id='b'").run();
    assert.equal(folderState(h).pending, 2);
    assert.equal(syncFolder(h), 3);
    assert.equal(readFileSync(join(out, "112026", "26", `${key(1)}-nfe.xml`), "utf8"), "<autorizada/>");
    assert.deepEqual(readdirSync(join(out, "112026", "3")).sort(), [`${key(2)}-canc.xml`, `${key(2)}-nfe.xml`]);

    // pasta que não pode ser criada (um arquivo no caminho): avisa, não perde, e grava quando voltar
    const blocked = join(dir, "arquivo");
    writeFileSync(blocked, "x");
    setFolder(h, join(blocked, "sub"));
    syncFolder(h);
    const st = folderState(h);
    assert.equal(st.pending, 4, "3 notas e 1 inutilização esperando");
    assert.ok(st.error, "erro aparece para a tela");
    rmSync(blocked);
    assert.equal(syncFolder(h), 5);
    assert.deepEqual(folderState(h), { path: join(blocked, "sub"), pending: 0, error: null });
    setFolder(h, null);
    assert.deepEqual(folderState(h), { path: null, pending: 0, error: null });
  } finally {
    h.raw.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
