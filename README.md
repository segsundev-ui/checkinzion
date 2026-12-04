# Check-in do Festival de Natal

O iPhone abre o site como app na Tela de Início e envia imagens da câmera traseira ao emulador Android. O **Multi Autoatendimento 2026.11.27** continua responsável por ler o código, aplicar as regras e registrar o que fizer parte do seu fluxo. A página mostra a tela do Android.

```text
iPhone (Safari/PWA) ←→ Render Web Service (HTTPS/WSS) ←→ ponte Linux (WSS)
                                                            ↓ câmera virtual
                                                     Android + APK original
```

Cada estação tem um operador conectado por vez. Para operação simultânea, cada estação usa seu próprio Android, dispositivo de câmera virtual e par de chaves. O Render hospeda a página e encaminha as mensagens. As conexões precisam de internet até o Render e o Android precisa alcançar o sistema da empresa.

## Testes locais

Instale Node.js 24 e execute na raiz do repositório.

```sh
npm ci
npm test
```

Os testes simulam os dois lados da conexão e verificam o envio de imagens, o retorno da tela, comandos de toque, chaves inválidas, queda e recuperação da ponte e isolamento entre duas estações. A simulação usa dados locais e não registra entradas.

Para incluir a simulação de câmera no Chrome em uma janela com dimensões de iPhone, defina `CHECKIN_CHROME_BIN` com o caminho do Chrome e rode `npm test`. Essa simulação verifica a captura de JPEG no navegador. Use um iPhone físico para validar o Safari.

## GitHub e Render

1. Abra o [painel do Render](https://dashboard.render.com/) e selecione **New → Blueprint**. Se o GitHub ainda não estiver conectado, autorize o acesso ao repositório [segsundev-ui/checkinzion](https://github.com/segsundev-ui/checkinzion).
2. Clique em **Connect** ao lado de `checkinzion`. Informe o nome `checkinzion`, selecione a branch `main` e mantenha `render.yaml` como caminho do Blueprint.
3. Gere duas chaves diferentes com o comando abaixo. Preencha `OPERATOR_TOKEN` com a primeira e `BRIDGE_TOKEN` com a segunda. Guarde a segunda para configurar a ponte Linux e compartilhe apenas o código de operador com a equipe.

```sh
node -e "for(let i=0;i<2;i++) console.log(require('node:crypto').randomBytes(24).toString('base64url'))"
```

4. Confira o Web Service `checkin-festival` e clique em **Deploy Blueprint**. O [render.yaml](render.yaml) configura Node.js com testes no build e o plano pago de **0,5 CPU e 512 MB** (antigo Starter), que fica ativo sem tráfego.
5. Abra o serviço após o deploy e copie sua URL `https://…onrender.com`. Abra a URL seguida de `/healthz` e confirme a resposta `ok`. Use a URL do serviço, sem `/healthz`, em `RELAY_URL` na ponte Linux.

O serviço usa o endereço `onrender.com` como origem padrão. Configure `PUBLIC_ORIGIN` com a origem HTTPS exata caso use um domínio próprio.

## Máquina que executa o APK

Use um Linux x86-64 com [KVM e Android Emulator](https://github.com/google/android-emulator-container-scripts#requirements), FFmpeg, [v4l2loopback](https://github.com/v4l2loopback/v4l2loopback), SDK Android com `emulator` e `adb` no PATH e um AVD x86-64. Rode a ponte e o Android na máquina que pode acessar o sistema da empresa, inclusive pela rede local do evento se for necessário.

1. Crie a câmera virtual na máquina Linux e confirme que o usuário da ponte e do emulador pode acessar `/dev/video10`.

   ```sh
   sudo modprobe v4l2loopback devices=1 video_nr=10 card_label=Festival exclusive_caps=0
   npm ci
   RELAY_URL='https://SEU-SERVICO.onrender.com' BRIDGE_TOKEN='CHAVE_DA_PONTE' \
     ANDROID_SERIAL=emulator-5554 VIDEO_DEVICE=/dev/video10 npm run bridge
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
   printf '%s\n' 'e864673ba72ef9a4349e436b8da799c7e8ade1ad02fcd1028b22330e6fadab6f  multi-autoatendimento.apk' \
     | sha256sum -c - && adb -s emulator-5554 install multi-autoatendimento.apk
   adb -s emulator-5554 shell am start -n com.tisoft.multi_autoatendimento/.MainActivity
   ```

   Faça o login e conceda as permissões do aplicativo no Android antes de operar pelo iPhone. Deixe o fluxo de leitura da empresa aberto. Os toques na página funcionam enquanto o APK está em primeiro plano.

## Validação com iPhone e pulseira

1. Abra a URL HTTPS no Safari. Use **Compartilhar → Adicionar à Tela de Início**. Ative **Abrir como App da Web** se a opção aparecer.
2. Abra pelo ícone, mantenha o nome da estação como `festival`, informe o código e toque em **Abrir câmera**.
3. Use uma pulseira de teste. Confirme que o APK apresenta o resultado e que a entrada aparece no sistema oficial. Teste também um código inválido e a releitura da mesma pulseira. Verifique a reação do aplicativo à perda de rede antes de usar com público.
4. Se a pulseira também tiver NFC, confirme com o fornecedor se o código impresso habilita o mesmo fluxo de entrada. Leitura obrigatória do chip precisa de um equipamento compatível. A câmera do PWA lê apenas o código impresso.

## Mais de uma estação

Use uma única instância do Web Service no Render para manter todas as conexões da sessão na mesma instância. Defina a variável `STATION_CONFIG` no Render com o JSON de todas as estações, em lugar de `OPERATOR_TOKEN` e `BRIDGE_TOKEN`.

```json
[
  { "id": "portao-a", "operatorToken": "CHAVE_OPERADOR_A", "bridgeToken": "CHAVE_PONTE_A" },
  { "id": "portao-b", "operatorToken": "CHAVE_OPERADOR_B", "bridgeToken": "CHAVE_PONTE_B" }
]
```

Substitua os exemplos por chaves exclusivas geradas acima. Configure cada processo da ponte com seu `STATION_ID`, `BRIDGE_TOKEN`, `ANDROID_SERIAL` e `VIDEO_DEVICE`. No iPhone, digite a estação correspondente e use seu código.
