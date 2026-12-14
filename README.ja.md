<p align="center">
  <img src="assets/readme/hero.ja.svg" width="100%" alt="serverless-wiki-on-aws：あなたの AWS アカウントで動く Markdown の Wiki。ブラウザー、AI アシスタント、Claude のどこからでも編集でき、3 つの入口は同じ権限チェックを通ります。誰も使っていないあいだは、何も動いていません。">
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/AWS-Serverless-232F3E?logo=amazonwebservices&logoColor=white" alt="AWS Serverless">
  <img src="assets/readme/badge-mcp.svg" alt="MCP with OAuth 2.1">
  <img src="https://img.shields.io/badge/Node.js-24-5FA04E?logo=nodedotjs&logoColor=white" alt="Node.js 24">
  <img src="https://img.shields.io/badge/pnpm-11-F69220?logo=pnpm&logoColor=white" alt="pnpm 11">
</p>

<p align="center">
  <a href="#手元で試す">手元で試す</a> ·
  <a href="#できること">できること</a> ·
  <a href="#しくみ">しくみ</a> ·
  <a href="#aws-へデプロイする">デプロイ</a> ·
  <a href="#詳しい情報">詳しい情報</a> ·
  <a href="README.md">English</a> | <b>日本語</b>
</p>

## しくみ

![しくみ：ブラウザーと MCP 経由の AI はどちらも同じ権限チェックを通り、あなたの AWS アカウントの Lambda、DynamoDB、S3、S3 Vectors、Bedrock、Cognito に届く](assets/readme/how-it-fits.ja.svg)

ブラウザーの画面、Amazon Bedrock の AI アシスタント、MCP（Model Context Protocol、AI クライアントとツールを接続する標準プロトコル）のクライアントは、どれも同じページを読み書きし、API 層がリクエストごとに行う同じ権限判定を通ります。
動作もデータの保管も運用者の AWS アカウントの中で完結します。計算資源はリクエストの分だけ課金され、使われていないときの固定費は月 3 ドルほどです（[使われていないときの費用](#使われていないときの費用)）。
デプロイするのは Lambda、API Gateway、DynamoDB、S3、S3 Vectors、CloudFront、Cognito、SQS、Bedrock です。Bedrock には、AI アシスタントを動かす Bedrock AgentCore Runtime を含みます。

すべてのサービスと矢印を描いた構成図は、[詳しい情報](#詳しい情報)にあります。

## できること

<table>
<tr>
<td width="33%" valign="top">
<img src="assets/readme/icon-mcp.svg" width="40" height="40" alt=""><br>
<b>Claude から使える</b><br>
<code>POST /mcp</code> の MCP サーバーを備え、Cognito を通した OAuth 2.1 でサインインします。Claude などの MCP クライアントが、あなたの権限の範囲で読み・検索・書き込みをします。
</td>
<td width="33%" valign="top">
<img src="assets/readme/icon-ai.svg" width="40" height="40" alt=""><br>
<b>書き換える前に聞く AI</b><br>
Bedrock の AI アシスタントが Wiki を検索して答え、変更は差分で見せます。承認するまで書き込みません。
</td>
<td width="33%" valign="top">
<img src="assets/readme/icon-search.svg" width="40" height="40" alt=""><br>
<b>意味でも語でも探せる検索</b><br>
S3 Vectors のハイブリッド検索。1 回の問い合わせで 1 つの順位を返し、抜粋とサジェストも出ます。
</td>
</tr>
<tr>
<td width="33%" valign="top">
<img src="assets/readme/icon-sso.svg" width="40" height="40" alt=""><br>
<b>好きな方法でサインイン</b><br>
メールアドレスとパスキーまたは認証アプリのコード、または OpenID Connect に対応した社内の認証基盤（IdP）。Microsoft Entra ID、Okta、OneLogin、Auth0、Keycloak など。
</td>
<td width="33%" valign="top">
<img src="assets/readme/icon-idle.svg" width="40" height="40" alt=""><br>
<b>使わないあいだは止まっている</b><br>
Lambda、DynamoDB、S3。払うのはリクエスト、保存、AI のトークンの分だけです。
</td>
<td width="33%" valign="top">
<img src="assets/readme/icon-lang.svg" width="40" height="40" alt=""><br>
<b>日本語と英語</b><br>
画面の言語はヘッダーで切り替えます。日本語の全文検索にも対応しています。
</td>
</tr>
</table>

ほかにも、次のものがそろっています。

- Markdown のページを、スペースごとのフォルダーとページの木構造で整理します
- IdP のグループをロールグループに対応づけると、サインインのたびに権限が IdP のグループに合わせて更新されます。パスワードでのサインインと併用できます
- スペース単位の権限を、API 層がリクエストごとに判定します。利用者が自分でサインアップすることはできず、運用者がアカウントを作ります。自分の権限を上げる API はありません
- 添付ファイルは presigned URL（署名付き URL、短時間だけ有効なリンク）で配信します。バケットはパブリックアクセスを全面ブロックします
- AI アシスタントの既定のモデルは Amazon Nova 2 Lite です。環境変数 `AI_MODEL_ID` で別の Bedrock のモデルに変更できます
- インフラは [AWS CDK Blocks](https://www.npmjs.com/package/aws-cdk-blocks)（Infrastructure-from-Code のフレームワーク）で定義します

![ページの閲覧画面。左にスペースのフォルダーとページの木構造、右に Markdown を描画した本文が並ぶ](assets/screenshot-page-ja.png)

*ページを読んでいるところです。ほかの画面は[詳しい情報](#詳しい情報)にあります。*

## 手元で試す

AWS アカウントは要りません。すべての Building Block が手元でモックとして動き、モックのデータは `.cdk-blocks/local/data/` に置かれます。
[Node.js 24](https://nodejs.org/) と [pnpm 11](https://pnpm.io/) が必要です（npm は使いません。`mise install` が `mise.toml` から両方を入れます）。

```bash
pnpm install
pnpm run local:add-user -- --email you@example.test   # 生成したパスワードを表示します
pnpm run dev                                          # http://localhost:3000 を開き、一度サインインします
# 開発サーバーを Ctrl-C で止めてから、自分を管理者にします
pnpm run seed-admin -- --local --email you@example.test
pnpm run dev
```

手元でも、デプロイ先と同じくサインアップは閉じています。そのため、先にアカウントを作ります。
`local:add-user` と `seed-admin` は、開発サーバーを止めてから実行します。データの保存先ファイルを開発サーバーが書き換えるためです。
`local:add-user` に `--password` を付けると、パスワードを自分で決められます。
最初のサインインで認証アプリの設定を求められます。手元のプールは 6 桁の数字なら何でも通します。また、手元のプールは最初のフォームの後にパスワードをもう一度求めます（デプロイしたプールでは求めません）。
権限の判定は本番と同じに動くため、作ったばかりのアカウントには、`seed-admin` で管理者にするまでスペースが 1 つも見えません。
AI アシスタントだけは模擬モデルにつながっており、決まった文面を返します。

## AWS へデプロイする

AWS アカウント、[AWS CLI 2.32.0 以上](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html)、Amazon Nova 2 Lite と Titan Text Embeddings V2 に対する Bedrock のモデルアクセスが必要です。

```bash
aws login --profile <プロファイル名>
pnpm run deploy
```

初回のデプロイは 2 回実行され、2 回目は `pnpm run deploy` が自動で行います。
1 回目で作られる CloudFront のアドレスを、Lambda の環境変数に設定するためです。
アドレスが既にある場合、デプロイは 1 回で終わります。

#### 使われていないときの費用

利用量に関係なくかかる月額です（us-east-1 と ap-northeast-1 の公開料金）。

| 項目 | 月額 | 作られる条件 |
|---|---|---|
| アラームの通知先トピック 2 つの KMS の鍵（スタックのリージョンと、CloudFront のアラーム用の us-east-1。スタック自体が us-east-1 にあるときは鍵 1 つ） | 2.00 ドル（us-east-1 では 1.00 ドル） | 常に |
| Secrets Manager：セッション Cookie と WebSocket の署名鍵 | 1 件 0.40 ドル。2 件、SSO を使うと 3 件 | 常に |
| CloudWatch のアラーム（7 本） | アカウントの無料枠 10 本を超えた分が 1 本 0.10 ドル | 常に |
| AWS WAF の web ACL と、API を CloudFront 経由に限るための秘密の値 | 2027-01-31 までは約 7.00 ドル（web ACL が 5.00 ドル、ルール 2 つが各 1.00 ドル）、2027-02-01 からは約 7.30 ドル。これに 0.40 ドル | 入口の制限（下の「Wiki に届く相手を絞る」）を使うときだけ |
| Secrets Manager：外部 IdP ごとに、その IdP のクライアントシークレットと、プール側の連携用アプリクライアントのシークレット | 1 件 0.40 ドル。IdP 1 件につき 2 件 | SSO を使うときだけ |

既定の構成で月約 2.80 ドルです（スタックが us-east-1 にあるときは 1.80 ドル）。入口の制限を使うと、2027-01-31 までは月約 10.20 ドル、2027-02-01 からは月約 10.50 ドルです。アラームの無料枠 10 本を使い切っているアカウントでは、0.70 ドルが加わります。Lambda、API Gateway、DynamoDB、S3、S3 Vectors、SQS、CloudFront、Cognito、Bedrock、AgentCore Runtime は利用量と保存量に応じた課金で、アクセスが無ければほぼゼロです。

利用に応じて増えるのは Bedrock です。AWS Budgets の予算が、このアカウントの Amazon Bedrock と Amazon Bedrock AgentCore の月の費用が 8 ドルを超えたとき、または 10 ドルを超える見込みになったときに、アラームの通知先トピックへ知らせます（`cdk-blocks/monitoring.ts` の `BEDROCK_MONTHLY_BUDGET_USD`）。Bedrock 上の Anthropic のモデルは別のサービス名で請求されるため、この予算には入りません。

#### アラーム

デプロイは、CloudFront の 5xx、ハンドラーのエラーとスロットリング、サーバーエラーで失敗した RPC メソッド、バックグラウンドジョブのデッドレターキュー、検索の索引への登録を依頼できなかったページを見張るアラームを作ります。デッドレターキューのアラームは、メッセージが残っているあいだ鳴ったままなので、キューを空にするまで 2 件目の失敗は通知されません。通知先は SNS のトピック 2 つです。コードにメールアドレスを書かないため、デプロイは購読者を登録しません。最初のデプロイの後に一度だけ登録してください。登録はその後のデプロイでも残ります。

```bash
# スタックのリージョンのトピック（バックエンドのアラームと Bedrock の予算）
aws cloudformation describe-stacks --stack-name <スタック名> \
  --query "Stacks[0].Outputs[?starts_with(OutputKey, 'HostingMonitoringTopicArn')].OutputValue" --output text
# us-east-1 のトピック（CloudFront のアラーム）
aws cloudformation describe-stacks --region us-east-1 --stack-name <スタック名>-CfMonitoring-<識別子> \
  --query "Stacks[0].Outputs[?OutputKey=='MonitoringTopicArnUsEast1'].OutputValue" --output text

aws sns subscribe --topic-arn <ARN> --protocol email --notification-endpoint <メールアドレス>   # 2 つ目は --region us-east-1 を付ける
```

<details>
<summary><b>最初のアカウントと管理者を作る</b></summary>

#### 最初のアカウントを作る

最初のアカウントは、運用者が Cognito のユーザープールに作ります。
パスワードは 12 文字以上で、大文字・小文字・数字・記号を各 1 つ以上含む必要があります。

```bash
# 名前がスタック ID で始まるプールが対象
aws cognito-idp list-user-pools --max-results 10 --profile <プロファイル名> --region <リージョン>

aws cognito-idp admin-create-user \
  --user-pool-id <ユーザープール ID> \
  --username you@example.com \
  --user-attributes Name=email,Value=you@example.com Name=email_verified,Value=true \
  --message-action SUPPRESS \
  --profile <プロファイル名> --region <リージョン>

# 初回サインインでパスワード変更を求められないよう、恒久的なパスワードとして設定する
aws cognito-idp admin-set-user-password \
  --user-pool-id <ユーザープール ID> \
  --username you@example.com \
  --password '<パスワード>' \
  --permanent \
  --profile <プロファイル名> --region <リージョン>
```

ユーザープールは MFA を必須にしており、2 つ目の要素は TOTP だけです。
そのため、運用者がブラウザーで最初にサインインすると、認証アプリの登録画面が出ます。
運用者は表示された QR コードを認証アプリで読み取り、そのアプリが出す 6 桁のコードを入力します。
2 回目以降のサインインは、コードの入力だけを求めます。

パスワードのアカウントは、サインインした後、アカウントのメニュー（パスキー）からパスキーを登録できます。
登録した後のブラウザでのサインインは、パスキーだけで済みます。端末の指紋・顔・PIN が、パスワードとコードの両方の代わりになります。
パスワードと認証アプリは、端末をなくしたときの予備として残ります。
MCP のクライアントはユーザープール自身の画面でサインインするので、これまでどおりパスワードとコードを使います。

パスキーは、Wiki を配信するドメインに結び付きます。既定は CloudFront のドメインです。
新しく作るスタックでは、そのドメインが分かる `pnpm run deploy` の 2 回目の段階で有効になります。すでにあるスタックでは、次のデプロイで有効になります。
**独自ドメインを使う予定があるなら、だれかがパスキーを登録する前に切り替えてください**（`MCP_PUBLIC_ORIGIN` にそのドメインを指定します）。
あとからドメインが変わると（独自ドメインへの切り替えや、スタックを作り直して CloudFront のドメインが変わった場合）、登録済みのパスキーはすべて使えなくなります。
利用者はパスワードとコードでサインインし、パスキーを登録し直します。

#### 最初の管理者を作る

運用者はブラウザで一度サインインします。
このサインインで利用者のプロフィールが作られ、次の手順で使う Cognito の `sub`（利用者の識別子）が確定します。
続いて権限テーブル（名前はスタック ID で始まり `-permissions` で終わります）に、自分を管理者として登録します。

```bash
aws dynamodb list-tables --profile <プロファイル名> --region <リージョン>
AWS_PROFILE=<プロファイル名> pnpm run seed-admin -- --table <テーブル名> --email you@example.com
```

`--email` で選べるのはパスワードのアカウントだけで、そのアドレスのアカウントが 1 つに限られるときだけです。
IdP 経由のアカウントは、アドレスでは選びません。そのアドレスは IdP が名乗らせたものにすぎないためです。
IdP の設定を誤って管理者が全員締め出されたときの復旧などで IdP 経由のアカウントを管理者にするときは、Cognito のコンソールでそのユーザー（ユーザー名は `<Cognito 登録名>_<IdP 側の sub>`）が本人であることを確かめ、アドレスの代わりに `--sub <sub>` を渡します。
スクリプトは書き込む前に、対象のアドレスとサインインの経路を表示します。アドレスだけでは対象が 1 つに決まらないときは、候補を並べて止まります。

2 人目以降の管理者は、最初の管理者が管理画面から追加します。

</details>

<details>
<summary><b>IdP でサインインできるようにする（OIDC）</b></summary>

OIDC に対応した IdP なら、設定する内容はどれも同じです。
Microsoft Entra ID の画面操作は付録 [`guides/sso-entra-id.ja.md`](guides/sso-entra-id.ja.md) に、OneLogin は付録 [`guides/sso-onelogin.ja.md`](guides/sso-onelogin.ja.md) にあります。
IdP は Wiki 自身の Cognito ユーザープールに登録するため、連携の利用者もプールのユーザーになります。識別子は全員がプールの `sub` に統一され、連携の利用者も MCP をそのまま使えます。

IdP の設定は、リポジトリルートの設定ファイル `sso.config.json` に書きます。ファイルが無ければ SSO は構成されず、サインイン画面にはパスワードの欄だけが表示されます。ファイルにはテナント ID とクライアント ID が載ります（クライアントシークレットは載せません）。コミットするのは非公開のクローンだけにしてください。

1. IdP 側に OIDC の Web アプリケーションを 1 つ作ります。リダイレクト URI は `https://<プールのサインインドメイン>/oauth2/idpresponse`（スタック出力 `SsoIdpRedirectUri` の値。SSO 有効化前なら `McpSignInDomain` に `/oauth2/idpresponse` を付けた値と同じです）、スコープは `openid email profile`、付与タイプは認可コードです
2. **利用者のグループを ID トークンのクレーム（トークンに載る属性）へ載せる設定を、IdP 側で有効にし、送るのは「このアプリに割り当てたグループだけ」にします。** クレームは既定で送らない IdP が多く、忘れると誰にも権限が付きません。絞り忘れると、グループの多い利用者ではグループを受け取る Cognito の属性（最大 2048 文字）が溢れ、やはり権限が付きません
3. IdP のクライアントシークレットを、デプロイより先に Secrets Manager へ入れます（デプロイ時に CloudFormation が読みます。シークレット 1 件あたり月 0.40 USD かかります）

   ```bash
   aws secretsmanager create-secret --name '<スタック名>-sl-wiki-sso-idp-client-secret' \
     --secret-string '<クライアントシークレット>'
   ```

4. `sso.config.json` を書いてデプロイします。SSO を初めて有効にするデプロイは、自動で 2 回実行されます

   ```json
   {
     "idps": [
       {
         "name": "sso",
         "issuerUrl": "https://<IdP の発行者 URL>",
         "clientId": "<IdP のクライアント ID>"
       }
     ]
   }
   ```

   エントリの任意フィールドは `label`（サインインボタンの表示名）、`groupsClaim`（既定 `groups`）、`scopes`（既定 `openid email profile`。Okta と OneLogin はグループを載せるのに `groups` を足します）、`secretName`（シークレットを既定と別の名前で作ったとき）、`registrationName`（Cognito がこの IdP を呼ぶ名前。連携ユーザー名の接頭辞になるため、あとから変えると別のアカウントとして扱われます）です。独自ドメインを使うときは、トップレベルの `callbackOrigins` 配列で戻り先のオリジンを書きます。

5. 管理画面の「ロールグループ」を開き、「外部 IdP のグループとの対応」に、どの IdP かと、クレームに載るグループの識別子（Entra ならグループの表示名ではなくオブジェクト ID、OneLogin ならロールの名前）を行で入れます

IdP は複数登録できます。2 件目以降は `idps` 配列にエントリを足します。配列の並び順がサインインボタンの並び順になり、`name` が IdP を識別します。プールには IdP ごとに登録とクライアントの組ができ、サインイン画面には IdP ごとのボタンが並びます。先頭のエントリは、名前に接尾辞の付かないリソース（プールの登録、アプリクライアント、そのシークレット）を使います。稼働中のスタックでは、配列の順序を入れ替えず、後ろのエントリを残したまま先頭だけを消さないでください。下の削除の確認は名前しか比べないので、どちらも検出しません。

ファイルからエントリを消してデプロイすると、デプロイスクリプトがプールの登録済み IdP と突き合わせ、エラーで停止します（編集ミスで連携サインインが壊れないようにするためです）。削除する意図があるときは `SSO_REMOVE=<名前>` を付けて実行します（改名は旧名の削除として扱います。全削除は `SSO_REMOVE=true` です）。

IdP を登録済みのスタックを、アプリクライアントのシークレットを SSM Parameter Store に置いていた版から更新するとき、デプロイは自動で 2 周します。1 周目から、2 周目が終わった後の最長 5 分ほどまで、連携サインインは失敗します。パスワードのサインインには影響しません。利用の少ない時間に実行してください。

> **フェデレーションの利用者の権限は、IdP 側で調整してください。**
> サインインのたびに、Wiki はその利用者のロールグループを IdP のクレームどおりに書き換えます（無いものは消します）。
> そのため Wiki の管理画面から変えても、次のサインインで消えます。画面もその割り当ては読み取り専用で見せます。
> IdP 側でグループから外しても、Wiki に反映されるのは次回のサインイン時です。すぐに止めたいときは、IdP 側でその利用者のサインインを止めてください。
> 一方、Wiki 側で対応づけそのものを消すと、対応づけられていた利用者全員からその場で権限が外れます。

パスワードでのサインインは無効になりません。IdP の設定を誤ったときに、設定を直しに入る手段を残すためです。
プールの MFA（多要素認証）必須の設定はパスワードのアカウントにだけ効くので、連携の利用者の MFA は IdP 側で設定します（Entra なら条件付きアクセス）。
同じメールアドレスでも、パスワードのアカウントと IdP のアカウントは別ユーザーで、権限も別々に付きます。

SAML には対応しません。

</details>

<details>
<summary><b>Claude などの MCP クライアントに登録する</b></summary>

`.mcp.json.example` を `.mcp.json` に写し、CloudFront のドメインと、スタック出力 `McpClientId` の値を埋めます。

```bash
aws cloudformation describe-stacks --stack-name <スタック名> --profile <プロファイル名> \
  --query 'Stacks[0].Outputs[?OutputKey==`McpClientId`].OutputValue' --output text
```

claude.ai から使うときは、claude.ai の設定でカスタムコネクタを追加し、URL に `https://<CloudFront のドメイン>/mcp` を入れます。
「Use your own OAuth client」を選び、クライアント ID に `McpClientId` の値を入れ、シークレットは空にします。
Cognito のサインイン画面が開くので、パスワードと認証アプリのコードでサインインします。

</details>

<details>
<summary><b>Wiki に届く相手を絞る（任意）</b></summary>

Wiki の中身はもともとサインインが無いと読めませんが、サインイン画面と API にはインターネットの誰でも届きます。
これを絞るには、リポジトリの直下に `entry-guard.config.json` を置いてデプロイします。
ファイルが無ければ、以下のものは何も作られません。

```json
{
  "mode": "count",
  "allowCountries": ["JP"],
  "claudeAi": { "enabled": true }
}
```

- `allowCountries` は、すべてのパスに届いてよい国（ISO 3166-1 の 2 文字、大文字）です。自分と利用者がいる国を書きます。運用者ごとの方針なので、このファイルは非公開の clone にだけコミットします。
- `claudeAi.enabled` を有効にすると、Anthropic が公開している送信元の範囲から MCP の 4 つのパス（`/mcp` と OAuth の発見文書 3 つ）への要求も通します。claude.ai のコネクタは Anthropic のサーバーから来るためです。範囲が変わったときは `claudeAi.sourceRanges` で差し替えます。
- `rateLimit` は、1 つの送信元 IP が 5 分間に送れる要求の数です（既定は 1000）。
- `mode` は、`count` なら何も止めずに「止めるはずだった要求」を記録するだけ、`block` なら止めます。

デプロイで足されるもの：

- us-east-1 の別スタック `<スタック名>-entry-guard` に、CloudFront 用の web ACL。CloudFront 用の web ACL は us-east-1 にしか置けないので、us-east-1 も CDK のブートストラップが要ります。止めた（数えた）要求は、そこの CloudWatch Logs のロググループ `aws-waf-logs-<スタック名>-entry-guard` に残り、`authorization`、`cookie`、クエリ文字列は伏せられます。
- CloudFront が API へ `Referer` ヘッダとして送る、Secrets Manager の値。`block` では REST API のリソースポリシーがこの値の無い要求を拒否するので、`execute-api` の URL に直接来た要求は 403 になります。

最初は `count` でデプロイし、自分の端末やクライアントからの要求が記録に出ていないことを確かめてから `block` に切り替えます。
海外へ行くときは、出発前に国を足してデプロイします。
Cognito のサインイン画面のドメイン、Cognito の公開 API、Realtime の WebSocket は対象外です。
費用は、AWS WAF の web ACL が 1 つ（2027-02-01 からの料金で月約 7.30 ドルと要求の分）と、Secrets Manager の値が月 0.40 ドルです。
値の取り替え方は v2026.11.28 のリリースノートにあります。

</details>

<details>
<summary><b>設定（環境変数）</b></summary>

| 環境変数 | 既定 | 役割 |
|---|---|---|
| `CORS_ALLOWED_ORIGINS` | `pnpm run deploy` がスタックの出力から読みます | S3 のバケットが presigned URL の要求を受け付けるオリジンの一覧（カンマ区切り）です。一致するものが無いと、ブラウザからの添付ファイルの操作が失敗します。カスタムドメインを使っているときと、配信オリジンが複数あるときは、明示的に指定します。ワイルドカードは受け付けません |
| `MCP_PUBLIC_ORIGIN` | `pnpm run deploy` がスタックの出力から読みます | MCP の OAuth メタデータが公示するオリジンで、パスキーを結び付けるドメインでもあります。カスタムドメインのときは、だれかがパスキーを登録する前に明示的に指定します |
| `AI_MODEL_ID` | `global.amazon.nova-2-lite-v1:0` | AI アシスタントが呼ぶ Bedrock のモデルです。既定は Amazon Nova 2 Lite の Global 推論プロファイル（リクエストを対応リージョンへ振り分ける定義）です。`jp.amazon.nova-2-lite-v1:0` は推論を日本国内のリージョンに限定し、`global.anthropic.claude-sonnet-4-6` と `global.anthropic.claude-sonnet-5` はツール選択の精度が上がり料金も上がります。どのモデルも、Bedrock 側でモデルアクセスを先に有効にする必要があります（この環境変数はアクセス権を与えません）。未設定や空文字のときはエラーにならず、既定値が使われます |

</details>

<details>
<summary><b>リージョン</b></summary>

CloudFormation のスタックは、AWS CLI のプロファイルに設定されたリージョンへデプロイされます。動作を確認済みなのは `ap-northeast-1`（東京）です。どのリージョンでも、S3 Vectors、Bedrock AgentCore Runtime、上の 2 つの Bedrock のモデルが使える必要があります

</details>

<details>
<summary><b>sandbox と撤去</b></summary>

#### sandbox

`pnpm run sandbox` は、バックエンドを AWS に置き、フロントエンドを手元で動かします。
フロントエンドのオリジンは自動では設定されないため、環境変数で指定します。

```bash
CORS_ALLOWED_ORIGINS=http://localhost:3000 pnpm run sandbox
```

#### 撤去する

```bash
pnpm run sandbox:destroy   # sandbox のスタックを、データごと消します
pnpm run destroy           # デプロイしたスタックを消します
```

`pnpm run sandbox:destroy` は、テーブルもバケットもスタックと一緒に消します。
`pnpm run destroy` は、DynamoDB のテーブル、本文と添付のバケット、検索用のベクトルバケットを残す設定です。
残っているあいだは保存の料金がかかります。消すときは運用者が手動で削除します。

</details>

## 詳しい情報

<details>
<summary><b>構成図（全体）</b></summary>

![構成図。CloudFront と S3 が SPA を配信し、API Gateway がブラウザと MCP の呼び出しを 1 つの Lambda へ渡す。Lambda が DynamoDB で権限を判定し、本文と添付を S3 に置き、S3 Vectors で検索する。AI アシスタントは、Lambda が起動する Bedrock AgentCore Runtime の上で動く](assets/architecture.png)

*実線の矢印は同期のリクエスト経路を、破線の矢印は非同期の処理の流れを表します。*

</details>

<details>
<summary><b>ほかの画面</b></summary>

![スペースの一覧。カード 1 枚が 1 つのスペースで、サインイン中のアカウントが持つ権限を各カードが示す](assets/screenshot-spaces-ja.png)

*スペースの一覧です。カードのバッジは、サインイン中のアカウントがそのスペースに持つ権限を表します。*

![検索結果。カード 1 枚が 1 ページで、所属スペースと本文の抜粋を並べる](assets/screenshot-search-ja.png)

*検索の結果です。*

![ページの閲覧画面の右に AI アシスタントの欄が開き、質問への回答を表示している](assets/screenshot-ai-ask.png)

*AI アシスタントに質問したところです。*

![変更の確認画面。新しいページの Markdown 全体を追加行の差分として表示し、AI アシスタントの欄に承認と破棄のボタンが並ぶ](assets/screenshot-ai-create.png)

*AI アシスタントにページの作成を頼んだところです。利用者が承認するまで、AI アシスタントは Wiki に書き込みません。*

![変更の確認画面。本文全体の中で、削除する行を赤、置き換える行を緑で示し、変わった文字をハイライトする](assets/screenshot-ai-diff.png)

*既存ページの編集は、承認の前に差分で確かめられます。*

</details>

<details>
<summary><b>ディレクトリ構成</b></summary>

```
serverless-wiki-on-aws/
├── cdk-blocks/           # バックエンド
│   ├── index.cdk.ts      # CDK アプリ（Building Block の宣言は resources.ts）
│   ├── index.ts          # フロントエンドが呼ぶ API
│   ├── access.ts         # 権限判定
│   ├── wiki-ops.ts       # ページ、ツリー、検索の操作
│   ├── search-index.ts   # 検索の索引への書き込みとハイブリッド検索
│   ├── mcp.ts            # MCP サーバー（POST /mcp）
│   └── scripts/          # deploy、sandbox、seed-admin、destroy
├── src/                  # フロントエンド（React 19 + Vite + Cloudscape）
│   ├── app/              # ルーティング、プロバイダー、画面の外枠
│   ├── features/         # spaces、pages、search、assistant、auth、admin
│   ├── components/       # feature をまたいで使う UI 部品
│   └── lib/              # Markdown、差分、ルーター、TanStack Query、日英の辞書
├── test/                 # API 全体を通す E2E テストと、単体テスト
├── assets/               # この文書に載せる画面の画像、図、アイコン
└── README.md             # 英語版のこの文書
```

</details>

<details>
<summary><b>制約</b></summary>

- **語の一致は単語の単位で判定します。** S3 Vectors の日本語の解析器をそのまま使っているためです。語の途中（「マネコ」で「リビアヤマネコ」）や、長音の有無の違い（「サーバ」と「サーバー」）では一致しません。入力途中のサジェストも、語を打ち終えるまで出ません。
- **手元の開発サーバーでは、検索は部分一致の簡易版で動きます。** S3 Vectors に手元で動く代わりが無いためです。ハイブリッド検索の結果は sandbox で確かめます。
- **本文の中の生の HTML は描画しません。** Markdown は CommonMark（Markdown の標準仕様）に GFM（GitHub Flavored Markdown、GitHub 方言）の表・タスクリスト・取り消し線を足した範囲を描画し、1 つだけの改行も改行として扱いますが、本文に書いた HTML タグは解釈せず、文字のまま表示します。画像として埋め込めるのはそのページ自身の添付だけで、それ以外の画像はリンクとして表示します。検索結果の抜粋は Markdown を解釈せず、記法を記号のまま表示します。
- **最初のアカウントの作成には AWS CLI の操作が必要です。** デプロイ直後に、運用者が AWS CLI で Cognito にアカウントを作り、一度サインインしてから `pnpm run seed-admin` を実行します。
- **監査ログと、API のレートリミット（呼び出し回数の制限）はありません。**

</details>

## 参考

- [AWS CDK Blocks](https://github.com/aws/cdk-blocks)：このプロジェクトの実装基盤
- [Amazon S3 Vectors のハイブリッド検索](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-vectors-hybrid-search.html)：検索の基盤
- [Model Context Protocol](https://modelcontextprotocol.io/)：`/mcp` エンドポイントのプロトコル
- [Cloudscape Design System](https://cloudscape.design/)：画面に使っている UI 部品のデザインシステム

## ライセンス

[MIT License](LICENSE)
