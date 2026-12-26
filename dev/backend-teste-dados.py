# Completa os dados demo para testar o desktop: EAN nos produtos e cadastro fiscal de homologação FICTÍCIO.
#   docker compose -f dev/backend-teste.compose.yml exec -T backend python manage.py shell -c "$(cat dev/backend-teste-dados.py)"
from apps.core.tenant import tenant_context
from apps.invoices.models import FiscalConfig
from apps.menu.models import Product
from apps.restaurants.models import Restaurant

loja = Restaurant.all_objects.get(trade_name="Burger Palace")
with tenant_context(loja.account):
    EANS = {"BP-REFRI": "7891000100103", "BP-AGUA": "7891000200209", "BP-SUCO": "7891000300305"}
    for codigo, ean in EANS.items():
        p = Product.all_objects.get(account=loja.account, internal_code=codigo)
        p.ean = ean
        p.save()
    c = FiscalConfig.all_objects.get(restaurant=loja, document_model="65")
    c.cnpj, c.ie, c.address_number, c.district = "11222333000181", "11111111", "1000", "Copacabana"
    c.csc_id, c.csc_token, c.offline_contingency = "1", "CSC-DE-TESTE-0123456789", True  # CSC fictício: o PDV o recebe pela rota desktop-csc
    c.save()
    # StarChef 3.2+: o perfil fiscal só vale nas lojas vinculadas a ele; sem o vínculo o PDV não recebe o perfil padrão
    if c.default_profile_id and hasattr(c.default_profile, "restaurants"):
        c.default_profile.restaurants.add(loja)
print("dados de teste ok:", ", ".join(EANS))
