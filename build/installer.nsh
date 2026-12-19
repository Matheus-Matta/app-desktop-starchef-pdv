; Instalador do Windows (electron-builder inclui este arquivo sozinho).
; Rede da loja (doc 10, seção 8): os PDVs da mesma loja conversam em TCP/UDP 47815. Instalado para todos os usuários
; (com administrador), a regra do firewall já nasce, só para redes privadas e de domínio e só para o executável do
; StarChef. Instalado só para o usuário, o Windows pergunta na primeira vez que o PDV abrir a porta.

!macro customInstall
  nsExec::Exec 'netsh advfirewall firewall delete rule name="StarChef Desktop - rede da loja"'
  nsExec::Exec 'netsh advfirewall firewall add rule name="StarChef Desktop - rede da loja" dir=in action=allow program="$INSTDIR\${APP_EXECUTABLE_FILENAME}" enable=yes profile=private,domain'
!macroend

!macro customUnInstall
  nsExec::Exec 'netsh advfirewall firewall delete rule name="StarChef Desktop - rede da loja"'
!macroend
