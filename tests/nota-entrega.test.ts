import assert from "node:assert/strict";
import { test } from "node:test";

import { buildIni, snapshot } from "../src/main/fiscal/ini.ts";
import type { FiscalKit } from "../src/main/fiscal/kit.ts";
import { danfe } from "../src/main/hardware/printers/receipts.ts";
import { addItem, addPayment, newSale, parseSale, type Sale, setDocument, setService } from "../src/shared/sale.ts";

const KIT = { restaurantId: "r", environment: "1", crt: "1", cscId: "1", offlineContingency: true, ibsCbs: false, strict: false, backendSeries: [1], provider: "manual", portalUrl: "", defaultProfile: "p", fetchedAt: "",
  issuer: { cnpj: "11222333000181", ie: "1", legalName: "L", tradeName: "L", street: "R", number: "1", district: "B", city: "Niterói", cityIbge: "3303302", uf: "RJ", zip: "24000000" },
  profiles: { p: { id: "p", name: "X", ncm: "21069090", cest: "", cfop: "5102", origin: "0", csosn: "102", cst: "", icms: 0, pisCst: "49", pis: 0, cofinsCst: "49", cofins: 0, approx: 0, ibsCbs: null } } } as unknown as FiscalKit;
const address = (city = "Niteroi") => ({ street: "Rua das Flores", number: "12", complement: "ap 301", district: "Icaraí", city, state: "RJ", zip: "24220-000", reference: "perto da praça" });
const base = addPayment(addItem(newSale("v"), { productId: "a", code: "1", description: "Pizza", unit: "UN", unitCents: 5000 }, "i"), "cash", 5000, "p");
const delivery = (sale: Sale, city?: string) => setService(sale, { kind: "delivery", customerId: "c", customerName: "Maria Silva", addressId: "e", addressText: "Rua das Flores, 12 - Icaraí", phone: "(21) 99999-8888", address: address(city) });
const ini = (sale: Sale) => buildIni(snapshot(sale, KIT, () => null), { series: 1, number: 1, cNF: "1", issuedAt: new Date(2026, 5, 1), tpEmis: "1" });

test("entrega com CPF: nome, endereço e telefone na identificação do consumidor; entrega em domicílio", () => {
  const out = ini(setDocument(delivery(base), "52998224725"));
  assert.match(out, /\[Destinatario\]\nCNPJCPF=52998224725\nxNome=Maria Silva\nindIEDest=9\nxLgr=Rua das Flores\nnro=12\nxCpl=ap 301\nxBairro=Icaraí\ncMun=3303302\nxMun=Niterói\nUF=RJ\nCEP=24220000\nFone=21999998888\n/);
  assert.match(out, /indPres=4/);
  assert.match(out, /\[DadosAdicionais\]\ninfCpl=Entrega - Ref: perto da praça/);
});

test("entrega sem CPF: tudo nas informações complementares", () => {
  const out = ini(delivery(base));
  assert.ok(!out.includes("[Destinatario]"));
  assert.match(out, /\[DadosAdicionais\]\ninfCpl=Entrega: Maria Silva - Rua das Flores, 12 - ap 301 - Icaraí - Niteroi\/RJ - CEP 24220-000 - Ref: perto da praça - Fone: 21999998888\n/);
});

test("entrega com CPF em outra cidade (sem código IBGE): nome na identificação, endereço no texto", () => {
  const out = ini(setDocument(delivery(base, "Rio de Janeiro"), "52998224725"));
  assert.match(out, /\[Destinatario\]\nCNPJCPF=52998224725\nxNome=Maria Silva\nindIEDest=9\n\n/);
  assert.match(out, /infCpl=Entrega: Maria Silva - Rua das Flores, 12 .*Rio de Janeiro\/RJ/);
});

test("balcão e retirada não mudam; venda antiga (sem endereço por partes) usa o texto do endereço", () => {
  const counter = ini(setDocument(base, "52998224725"));
  assert.match(counter, /xNome=CONSUMIDOR/);
  assert.ok(!counter.includes("DadosAdicionais") && counter.includes("indPres=1"));
  const old = setService(base, { kind: "delivery", customerId: "c", customerName: "João", addressId: "e", addressText: "Rua A, 1 - Centro" });
  assert.match(ini(old), /infCpl=Entrega: João - Rua A, 1 - Centro\n/);
});

test("venda guardada mantém telefone e endereço; DANFE impresso mostra o cliente da entrega", () => {
  const sale = setDocument(delivery(base), "52998224725");
  assert.deepEqual(parseSale(JSON.parse(JSON.stringify(sale))).service, sale.service);
  const text = danfe({ snapshot: snapshot(sale, KIT, () => null), series: 1, number: 1, accessKey: "1".repeat(44), protocol: null, issuedAt: new Date().toISOString(), contingency: false, portalUrl: "", hasQr: true }, 48);
  assert.match(text, /Maria Silva/);
  assert.match(text, /Rua das Flores, 12 - ap 301 - Icaraí -\s+Niterói\/RJ/);
  assert.match(text, /Fone: 21999998888/);
  const plain = danfe({ snapshot: snapshot(delivery(base), KIT, () => null), series: 1, number: 1, accessKey: "1".repeat(44), protocol: null, issuedAt: new Date().toISOString(), contingency: false, portalUrl: "", hasQr: true }, 48);
  assert.match(plain, /CONSUMIDOR NAO IDENTIFICADO[\s\S]*Entrega: Maria Silva/);
});
