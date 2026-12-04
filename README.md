# Check-in do Festival de Natal

O [Android Emulator](https://developer.android.com/studio/run/emulator) executa o APK original do **Recepção de Clientes 2026.11.27**. O site mostra a tela do APK e encaminha os toques. A ponte Linux pode encaminhar a câmera do iPhone ao Android. O APK usa a conexão com o PDVLegal para registrar o check-in.

```text
iPhone (Safari/PWA) ←→ Render Web Service (HTTPS) ←→ ponte Android (WSS)
                                                            ↓ câmera virtual
                                                     Android + APK original
```

Todos entram pela mesma URL com um código compartilhado. O Web Service do Render serve o frontend e o backend. Ele distribui os celulares entre até doze emuladores conectados e mantém uma fila quando todos estão ocupados. Cada emulador atende a um celular por vez. O Android precisa alcançar o sistema da empresa.

## Testes locais

Instale Node.js 24 e execute na raiz do repositório.

```sh
npm ci
npm test
```

Os testes usam Androids e celulares simulados para verificar doze conexões simultâneas, fila, reconexão, isolamento das telas, envio de imagens, toques e limite de tentativas de código. As simulações usam dados locais.

Para testar a tela e a câmera simulada no Chrome, defina `CHECKIN_CHROME_BIN` com o caminho do Chrome e rode `npm test`. O perfil de desktop usa WebSocket. O perfil de iPhone recebe a tela continuamente por HTTPS e pode recorrer às consultas HTTP quando a rede interrompe a transmissão. Use um iPhone físico para validar o Safari.

## GitHub e Render

Se o Web Service `checkin-festival` já estiver criado, abra **Environment** nesse serviço, altere `OPERATOR_TOKEN` e selecione **Save and deploy**. A URL desse serviço continua sendo a da equipe.

1. Para o primeiro deploy, abra o [painel do Render](https://dashboard.render.com/) e selecione **New → Blueprint**. Se o GitHub ainda não estiver conectado, autorize o acesso ao repositório [segsundev-ui/checkinzion](https://github.com/segsundev-ui/checkinzion).
2. Clique em **Connect** ao lado de `checkinzion`. Informe o nome `checkinzion`, selecione a branch `main` e mantenha `render.yaml` como caminho do Blueprint.
3. Em `OPERATOR_TOKEN`, escolha o código compartilhado do evento. Use pelo menos seis letras ou números. Também são aceitos hífen e sublinhado. As letras maiúsculas e minúsculas são distintas. Em `BRIDGE_TOKEN`, use uma chave de pelo menos 32 caracteres do mesmo conjunto, diferente do código do evento. Essa chave é usada pelas pontes Android.

   Para gerar a chave da ponte no PowerShell 5.1, use:

   ```powershell
   $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
   $bytes = New-Object byte[] 24
   $rng.GetBytes($bytes)
   $rng.Dispose()
   [BitConverter]::ToString($bytes).Replace('-', '')
   ```

4. Confira o Web Service `checkin-festival` e clique em **Deploy Blueprint**. O [render.yaml](render.yaml) configura Node.js com testes no build e o plano pago de **0,5 CPU e 512 MB** (antigo Starter), que fica ativo sem tráfego.
5. Abra o serviço após o deploy e copie sua URL `https://…onrender.com`. Abra a URL seguida de `/healthz` e confirme a resposta `ok`. Use a URL do serviço, sem `/healthz`, em `RELAY_URL` na ponte Linux.

O serviço usa o endereço `onrender.com` como origem padrão. Configure `PUBLIC_ORIGIN` com a origem HTTPS exata caso use um domínio próprio.

## Máquina que executa o APK

O Android roda na máquina que executa o emulador. O Render hospeda o site e a conexão com os celulares. A ponte captura a tela e comprime as imagens nessa máquina. Enquanto o emulador estiver ligado e conectado, a página mostra a tela do APK e oferece toque, rolagem, teclado e Voltar. Para operar sem depender de um PC ligado, hospede os emuladores em uma máquina com [virtualização KVM](https://github.com/google/android-emulator-container-scripts#requirements) e acesso ao PDVLegal.

O Web Service atual tem 512 MB de RAM e a instância consultada não expõe `/dev/kvm`. A emulação por software do [Android Emulator](https://developer.android.com/studio/run/emulator-commandline) é documentada como lenta e sem suporte. Valide a hospedagem do Android antes de usar o site para a operação.

### Windows para abrir e controlar o APK pelo navegador

Use o [Android Emulator](https://developer.android.com/studio/run/emulator) com um AVD x86-64 chamado `FestivalAPK`. Na pasta do projeto, rode `npm ci`. Configure `BRIDGE_TOKEN` na sessão local e execute `npm run android:windows`. O inicializador usa a URL do serviço atual, confere o SHA-256 de `app-release.apk` na pasta Downloads e instala o APK preservando os dados do AVD. Se precisar, use `ANDROID_HOME`, `ANDROID_AVD_HOME`, `ANDROID_AVD_NAME`, `APK_PATH` e `RELAY_URL` para apontar o inicializador às suas instalações.

### Linux para transmitir a câmera do iPhone ao APK

Use um Linux x86-64 com [KVM e Android Emulator](https://github.com/google/android-emulator-container-scripts#requirements), FFmpeg, [v4l2loopback](https://github.com/v4l2loopback/v4l2loopback), SDK Android com `emulator` e `adb` no PATH e um AVD x86-64. Rode a ponte e o Android na máquina que pode acessar o sistema da empresa, inclusive pela rede local do evento se for necessário.

1. Crie a câmera virtual na máquina Linux e confirme que o usuário da ponte e do emulador pode acessar `/dev/video10`.

   ```sh
   sudo modprobe v4l2loopback devices=1 video_nr=10 card_label=Festival exclusive_caps=0
   npm ci
   RELAY_URL='https://SEU-SERVICO.onrender.com' BRIDGE_TOKEN='CHAVE_DA_PONTE' \
     STATION_ID=festival-01 ANDROID_SERIAL=emulator-5554 VIDEO_DEVICE=/dev/video10 npm run bridge
   ```

   A ponte fornece uma imagem preta enquanto aguarda a câmera do iPhone. Após iniciá-la, abra outro terminal e confirme que a webcam Festival está na lista do emulador.

2. Use em `-camera-back` o identificador `webcamN` mostrado para `/dev/video10`.

   ```sh
   emulator -avd Festival -webcam-list
   emulator -avd Festival -port 5554 -camera-back webcam0 -camera-front none -no-snapshot
   ```

3. Verifique o SHA-256 do APK original, instale no Android e abra o aplicativo.

   ```sh
   cd /pasta/do/apk
   printf '%s\n' '89c0d68d6612659f7c517017b58d55b5253e522aa094a548cc6a6132a70e14df  app-release.apk' \
     | sha256sum -c - && adb -s emulator-5554 install -r app-release.apk
   adb -s emulator-5554 shell am start -n com.tisoft.recepcao_pdv/.MainActivity
   ```

   Em **Configurações**, informe o IP ou DNS do servidor PDVLegal e valide a conexão e a licença. Conceda a permissão de câmera no Android e deixe o fluxo de leitura aberto para operar pelo iPhone.

## Validação com iPhone e pulseira

1. Abra a URL HTTPS no Safari. Use **Compartilhar → Adicionar à Tela de Início**. Ative **Abrir como App da Web** se a opção aparecer.
2. Abra pelo ícone, informe o **Código de acesso** e toque em **Conectar**. Use o olho para conferir o código enquanto digita. A sessão pode ser retomada na mesma aba por até 12 horas. Ao clicar em **Sair**, o site encerra a sessão e libera o Android para o próximo celular.
3. Assim que um Android ficar disponível, a tela cheia do APK aparece no iPhone. Abra o botão de três pontos para ver os controles, reduzir a tela ou sair. O controle **Câmera do iPhone** fica disponível nas pontes configuradas para receber a câmera. O estado **Aguardando Android** indica que o código foi aceito e que o site espera a conexão do emulador.
4. Use uma pulseira de teste. Confirme que o APK apresenta o resultado e que a entrada aparece no sistema oficial. Teste também um código inválido e a releitura da mesma pulseira. Verifique a reação do aplicativo à perda de rede antes de usar com público.
5. Para pulseiras com NFC, confirme com o fornecedor se o código impresso habilita o mesmo fluxo de entrada. O [Android Emulator](https://developer.android.com/studio/run/advanced-emulator-usage#limitations) não oferece NFC. Se o fluxo exigir o chip, use um aparelho ou leitor NFC compatível com o PDVLegal.

## Mais de um celular ao mesmo tempo

Mantenha uma única instância do Web Service no Render. Para cada celular que pode ler em paralelo, abra um AVD com uma cópia do APK original e uma ponte com seu próprio `STATION_ID`, por exemplo `festival-01` e `festival-02`. As pontes usam a mesma URL e o mesmo `BRIDGE_TOKEN`. Se os AVDs estiverem na mesma máquina, cada um também precisa de sua própria porta ADB e de seu próprio `VIDEO_DEVICE`.

Atualize o código da ponte junto com o site. O servidor associa as imagens à sessão atual de cada celular. Comece validando o APK, a conta da empresa e uma pulseira com um iPhone. Depois faça o teste de operação simultânea com a quantidade de emuladores prevista.

Use dados Android separados e persistentes para cada emulador. Confirme com o PDVLegal quantos terminais a licença da operação pode ativar.
