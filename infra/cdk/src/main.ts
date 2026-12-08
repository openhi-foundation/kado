import { App } from "aws-cdk-lib";
import { buildInstallation } from "./kado";

const app = new App();

buildInstallation(app, {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION,
});

app.synth();
