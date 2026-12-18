import { organizationMethods } from "../organizations";
import { roleMethods } from "../roles";
import { modelMethods } from "../models";
import { budgetMethods } from "../budget";
import { spendMethods } from "../spend";
import { repositoryMethods } from "../repositories";
import { boardMethods } from "../boards";
import { pullMethods } from "../pulls";
import { slackMethods } from "../slack";
import { chatMethods } from "../chat";
import { handoffMethods } from "../handoffs";
import { workerMethods } from "../workers";
import { taskMethods } from "../tasks";
import { deliveryMethods } from "../deliveries";
import { leaseMethods } from "../leases";
import { artifactMethods } from "../artifacts";
import { waitMethods } from "../waits";
import { resultMethods } from "../results";
import { operatorMethods } from "../operator";

export const organization = {
  ...organizationMethods,
  ...roleMethods,
  ...modelMethods,
  ...budgetMethods,
  ...spendMethods,
  ...repositoryMethods,
  ...boardMethods,
  ...pullMethods,
  ...slackMethods,
  ...chatMethods,
  ...handoffMethods,
};

export const execution = {
  ...workerMethods,
  ...taskMethods,
  ...deliveryMethods,
  ...leaseMethods,
  ...artifactMethods,
  ...waitMethods,
  ...resultMethods,
  ...operatorMethods,
};
