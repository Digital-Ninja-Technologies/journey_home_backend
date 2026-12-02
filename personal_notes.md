












I've structured these as four independent implementation instructions. Each one can be given directly to an AI coding agent (Cursor, Codex, Claude Code, etc.) to implement the documentation system in a project.

I've made one requirement particularly important across all four instructions: **the agent must examine the actual application architecture and trace response structures from database models through repositories, services and controllers before documenting them. It must never invent generic response structures.**

# API Documentation Integration Instructions

## The Documentation Standard

Implement a code-first, automatically generated API documentation system using OpenAPI and Scalar.

The project must have two complementary forms of documentation:

1. **README.md:** A manually maintained project and developer guide covering project overview, features, setup, configuration, environment variables, project structure, commands, database workflow, deployment and API documentation access.
2. **Generated API Reference:** An interactive API documentation interface generated from the application's actual schemas, endpoint definitions and response structures.

The API documentation must be accessible through two runtime endpoints:

- `/api/docs` — Interactive Scalar API reference.
- `/api/openapi.json` — Raw generated OpenAPI specification.

Use Scalar as the documentation interface. It must support executing API endpoints directly, configuring authentication tokens, submitting request bodies and parameters, and inspecting actual HTTP responses.

Do not create a manually maintained Swagger YAML file or a static API reference document.

The implementation must prioritize accuracy, maintainability, minimal duplication and consistency between the actual application and its documentation.

---

# INSTRUCTION 1: Integrating API Documentation into a NEW Express.js Project

### Objective

Set up a new Express.js backend with an automatically generated OpenAPI documentation system using:

- Express.js
- TypeScript
- Zod for request validation and schema definitions.
- `@asteasolutions/zod-to-openapi` for OpenAPI generation.
- Scalar for interactive API documentation.
- Prisma or the project's chosen ORM for database operations.

The implementation must be modular and feature-based. Documentation definitions must not clutter route files, controllers or services.

### 1. Install and configure dependencies

Install the required packages:

```
npm install express zod @asteasolutions/zod-to-openapi @scalar/express-api-reference
```

Install development dependencies as required:

```
npm install -D typescript tsx @types/express @types/node
```

Configure TypeScript and the Express application normally.

Ensure the application has separate application initialization and server startup files.

### 2. Establish the project architecture

Use a feature-based architecture similar to:

```
src/
├── core/
│   ├── openapi/
│   │   ├── registry.ts
│   │   ├── config.ts
│   │   ├── reference.ts
│   │   ├── security.ts
│   │   └── schemas/
│   │       └── common.schema.ts
│   │
│   ├── middleware/
│   ├── errors/
│   ├── database/
│   └── utils/
│
├── modules/
│   ├── auth/
│   │   ├── auth.routes.ts
│   │   ├── auth.controller.ts
│   │   ├── auth.service.ts
│   │   ├── auth.repository.ts
│   │   ├── auth.schema.ts
│   │   └── auth.openapi.ts
│   │
│   ├── users/
│   │   ├── users.routes.ts
│   │   ├── users.controller.ts
│   │   ├── users.service.ts
│   │   ├── users.repository.ts
│   │   ├── users.schema.ts
│   │   └── users.openapi.ts
│   │
│   └── ...
│
├── app.ts
└── server.ts

prisma/
├── schema.prisma
└── migrations/
```

Adapt the architecture to the actual project requirements. Do not introduce unnecessary layers simply to accommodate documentation.

### 3. Establish Zod as the source of truth

Every endpoint that accepts user input must have an appropriate Zod schema.

Place schemas inside their respective feature modules.

For example:

`modules/users/users.schema.ts`

```
import { z } from 'zod';
import { extendZodWithOpenApi } from '@asteasolutions/zod-to-openapi';

extendZodWithOpenApi(z);

export const CreateUserSchema = z.object({
  fullName: z.string().min(2),
  email: z.string().email(),
  password: z.string().min(8),
}).openapi('CreateUser');

export const UserResponseSchema = z.object({
  id: z.string(),
  fullName: z.string(),
  email: z.string(),
}).openapi('UserResponse');

export type CreateUserInput = z.infer<typeof CreateUserSchema>;
```

This is illustrative. Actual schemas must reflect the application's data model, validation rules and response structures.

Use the same Zod request schemas for runtime validation and OpenAPI generation. Do not create separate, duplicate validation definitions.

### 4. Establish a centralized OpenAPI registry

Create a shared OpenAPI registry in:

`core/openapi/registry.ts`

It must:

- Initialize the OpenAPI registry.
- Register shared schemas.
- Support registration of endpoint definitions from individual modules.
- Generate the complete OpenAPI specification.
- Include project title, description, version and supported server URLs.
- Register shared security schemes.
- Support reusable error and pagination schemas where they genuinely match the application's implementation.

Use OpenAPI 3.0 or a compatible supported version.

### 5. Keep endpoint documentation outside route files

Every feature module must have an `*.openapi.ts` file for endpoint documentation metadata.

For example:

`modules/users/users.openapi.ts`

Register the endpoint's:

- HTTP method.
- Full API path.
- Tags.
- Summary.
- Description where necessary.
- Path and query parameters.
- Request body schema.
- Response schemas and status codes.
- Authentication requirements.
- Relevant error responses.

Import the relevant Zod schemas rather than recreating their definitions.

The actual Express route file should only handle route registration, middleware and controller connections.

Example:

```
router.post(
  '/',
  validate(CreateUserSchema),
  usersController.create,
);
```

Do not put OpenAPI registration objects inside route files.

### 6. Build reusable validation and error handling

Create a reusable validation middleware that uses Zod to validate:

- Request bodies.
- Query parameters.
- Path parameters.

Validation failures must follow the application's established error-handling convention.

Do not invent a generic error response structure for documentation. Examine the actual error middleware and document the response it really returns.

Where appropriate, create reusable OpenAPI error schemas that match the actual error format.

### 7. Generate and serve the documentation

Create a centralized documentation configuration.

It must:

1. Collect endpoint registrations from all feature modules.
2. Generate the complete OpenAPI document.
3. Expose the JSON specification at `/api/openapi.json`.
4. Expose Scalar at `/api/docs`.
5. Configure authentication support, including Bearer authentication if the application uses JWT.
6. Configure the correct API server URL.
7. Support environment-specific server URLs where necessary.

Do not manually maintain the generated JSON or YAML.

The generated specification must always reflect the registered application documentation definitions.

### 8. Document actual response structures — mandatory

Before creating response schemas for any endpoint, examine the actual application implementation.

Trace the data flow:

```
Database Models
      ↓
Repository
      ↓
Service
      ↓
Controller
      ↓
HTTP Response
```

Determine what the application actually returns, including:

- Response wrapper structure, if any.
- Success indicators.
- Messages.
- Returned data objects.
- Nested relationships.
- Pagination metadata.
- Optional and nullable properties.
- Date and monetary value serialization.
- Relevant status codes.
- Error response structures.

Do not assume that every endpoint returns:

```
{
  "success": true,
  "message": "Successful",
  "data": {}
}
```

Do not introduce a generic `data` wrapper or any other response convention simply to make documentation uniform.

If one endpoint returns a user object directly and another returns a paginated result, document those differences accurately.

If Prisma Decimal values are serialized as strings, document strings. If dates are serialized as ISO 8601 strings, document that. Never document raw database types as HTTP response types without checking the actual serialization.

Do not expose internal database fields, password hashes, refresh tokens or other sensitive implementation details.

Every documented response must correspond to an actual controller response or an explicitly implemented response transformation.

### 9. Register authentication and authorization

Document the authentication mechanisms actually implemented by the application.

For JWT-based authentication:

- Register an HTTP Bearer security scheme.
- Mark protected endpoints as requiring authentication.
- Leave public endpoints without authentication requirements.
- Document relevant authorization errors and status codes.
- Support token entry through Scalar's authentication interface.

Do not mark every endpoint as protected simply because the application has authentication.

### 10. Add documentation scripts and tests

Add appropriate package scripts, such as:

```
{
  "scripts": {
    "dev": "tsx watch src/server.ts",
    "build": "tsc",
    "start": "node dist/server.js",
    "test": "jest",
    "test:docs": "jest --runInBand"
  }
}
```

Use the project's actual test framework and build setup.

Add automated tests verifying:

- The OpenAPI JSON endpoint returns a valid document.
- The Scalar reference endpoint serves successfully.
- Expected endpoint paths and HTTP methods exist.
- Authentication schemes are correctly registered.
- Request and response schemas are present.
- Documented status codes match the implemented endpoints.
- Important endpoint definitions do not disappear during registration.

### 11. README requirements

Create a practical README containing:

- Project description and features.
- Technology stack.
- Prerequisites.
- Installation and setup.
- Environment variable reference table.
- Database setup and migrations.
- Development and production commands.
- API documentation links.
- Endpoint overview grouped by feature.
- Authentication explanation.
- Project structure.
- Testing instructions.
- Deployment and production notes.

The endpoint overview should be a concise summary, not a duplicate of the complete OpenAPI specification.

---

# INSTRUCTION 2: Integrating API Documentation into a NEW NestJS Project

### Objective

Set up a new NestJS backend with automatically generated OpenAPI documentation using:

- NestJS.
- `@nestjs/swagger`.
- NestJS Swagger CLI plugin.
- DTOs.
- `class-validator`.
- `class-transformer`.
- Scalar for the interactive documentation interface.

The implementation must follow NestJS conventions and avoid unnecessarily cluttering controllers with extensive documentation metadata.

### 1. Install and configure dependencies

Install:

```
npm install @nestjs/swagger
```

Ensure the project has:

```
npm install class-validator class-transformer
```

Configure the NestJS Swagger CLI plugin in `nest-cli.json`:

```
{
  "compilerOptions": {
    "plugins": [
      "@nestjs/swagger/plugin"
    ]
  }
}
```

Configure the plugin to recognize the project's DTO file naming conventions.

The plugin should generate much of the property-level documentation metadata from DTOs, reducing the need to manually add `@ApiProperty()` everywhere.

Use explicit decorators when additional descriptions, examples, formats or special schema behavior are necessary.

### 2. Establish a modular project architecture

Use a structure similar to:

```
src/
├── common/
│   ├── decorators/
│   ├── filters/
│   ├── guards/
│   ├── interceptors/
│   └── swagger/
│       ├── swagger.config.ts
│       └── swagger.constants.ts
│
├── modules/
│   ├── auth/
│   │   ├── dto/
│   │   │   ├── register.dto.ts
│   │   │   └── login.dto.ts
│   │   ├── auth.controller.ts
│   │   ├── auth.service.ts
│   │   └── auth.module.ts
│   │
│   ├── users/
│   │   ├── dto/
│   │   ├── users.controller.ts
│   │   ├── users.service.ts
│   │   └── users.module.ts
│   │
│   └── ...
│
├── app.module.ts
└── main.ts
```

Adapt the structure to the actual application.

### 3. Use DTOs as the source of truth

Every endpoint accepting structured input should have an appropriate DTO.

Example:

`modules/users/dto/create-user.dto.ts`

```
import {
  IsEmail,
  IsString,
  MinLength,
} from 'class-validator';

export class CreateUserDto {
  @IsString()
  @MinLength(2)
  fullName: string;

  @IsEmail()
  email: string;

  @IsString()
  @MinLength(8)
  password: string;
}
```

Use DTOs for both request validation and Swagger schema generation.

Enable NestJS's `ValidationPipe` globally where appropriate:

```
app.useGlobalPipes(
  new ValidationPipe({
    whitelist: true,
    transform: true,
    forbidNonWhitelisted: true,
  }),
);
```

Do not duplicate request schemas unnecessarily.

### 4. Create dedicated response DTOs

Define response DTOs separately from request DTOs.

For example:

```
export class UserResponseDto {
  id: string;
  fullName: string;
  email: string;
}
```

Use response DTOs that reflect the actual data returned by the controller.

Do not assume the response is identical to the database entity.

If the service maps a database model into a different HTTP response, document the mapped response rather than the underlying model.

Use appropriate Swagger decorators for response documentation.

### 5. Keep Swagger configuration centralized

Create:

`common/swagger/swagger.config.ts`

Use `DocumentBuilder` and `SwaggerModule` to configure:

- API title.
- Description.
- Version.
- Tags.
- Authentication schemes.
- Supported servers.
- Global documentation settings.

Configure Swagger centrally in `main.ts`.

Expose:

- `/api/docs` — Scalar interactive documentation.
- `/api/openapi.json` — Generated OpenAPI JSON.

Use the generated Swagger document as the source consumed by Scalar.

Scalar must not require a separately maintained specification.

### 6. Keep controllers reasonably clean

Use NestJS decorators such as:

- `@ApiTags()`
- `@ApiOperation()`
- `@ApiResponse()`
- `@ApiCreatedResponse()`
- `@ApiBearerAuth()`

Keep endpoint-specific descriptions and authentication metadata concise.

Use reusable custom decorators for genuinely shared response or authentication documentation where this reduces repetition without hiding endpoint-specific behavior.

Do not add large inline OpenAPI schema objects to controllers.

Use the Swagger CLI plugin to reduce repetitive property annotations.

### 7. Document actual response structures — mandatory

Before documenting responses, inspect the entire application data flow:

```
Prisma / TypeORM Entities
        ↓
Repository / Data Access
        ↓
Service
        ↓
Controller
        ↓
Interceptors / Serialization
        ↓
Actual HTTP Response
```

Examine:

- Database entities and relations.
- Service return values.
- DTO transformations.
- Response interceptors.
- Serialization rules.
- Global exception filters.
- Pagination implementations.
- Authentication guards.
- Actual HTTP status codes.

Do not assume every endpoint returns a generic structure such as:

```
{
  "success": true,
  "message": "Success",
  "data": {}
}
```

Only document a wrapper if the application actually implements it.

For example, if an endpoint returns:

```
{
  "id": "usr_123",
  "email": "user@example.com",
  "profile": {
    "firstName": "John"
  }
}
```

Its response DTO must reflect that actual structure.

Likewise, document nested objects, arrays, nullable fields, pagination and serialization accurately.

Never expose internal entity fields or sensitive information simply because they exist in the database model.

### 8. Authentication documentation

Configure the correct security schemes.

For JWT authentication:

- Register Bearer authentication.
- Use `@ApiBearerAuth()` on protected controllers or endpoints.
- Do not mark public routes as protected.
- Document authorization errors.
- Ensure Scalar allows users to enter and reuse their token.

If the application uses cookie sessions or multiple authentication methods, document those accurately.

### 9. Add documentation verification

Add E2E tests that verify:

- The OpenAPI document is accessible.
- Scalar serves successfully.
- Expected controllers and endpoints appear.
- Request DTOs generate correct schemas.
- Response DTOs generate correct schemas.
- Security definitions are present.
- Authentication requirements are correctly assigned.
- Important response status codes are documented.

### 10. README requirements

Write a practical README with:

- Project overview.
- Features.
- Technology stack.
- Requirements.
- Installation and configuration.
- Environment variables.
- Database and migration workflow.
- API documentation URLs.
- Endpoint overview.
- Project structure.
- Development scripts.
- Testing.
- Deployment and production notes.

The README should explain how to work with the project. The generated API reference should explain how to integrate with its endpoints.

---

# INSTRUCTION 3: Integrating API Documentation into an EXISTING NestJS Project

### Objective

Introduce the same generated API documentation system into an existing NestJS application without disrupting its current architecture, business logic, routing, authentication, database operations or response structures.

Use `@nestjs/swagger` and Scalar.

This is an integration task, not an instruction to rebuild or refactor the application.

### 1. Audit the existing application first

Before making changes, examine the entire project.

Inspect:

- `package.json`.
- `nest-cli.json`.
- `tsconfig.json`.
- `main.ts`.
- `app.module.ts`.
- All feature modules.
- Controllers.
- Services.
- Repositories, if present.
- Prisma or TypeORM entities.
- Request DTOs.
- Response DTOs, if present.
- Validation pipes.
- Guards.
- Interceptors.
- Exception filters.
- Authentication and authorization implementation.
- Existing tests.
- Existing README.

Understand how the application currently handles requests and responses.

Do not assume the project follows a particular architecture merely because it uses NestJS.

### 2. Preserve the existing implementation

Do not:

- Rewrite existing controllers.
- Change endpoint paths.
- Rename routes.
- Change HTTP methods.
- Change business logic.
- Change database models.
- Change request validation rules.
- Change authentication behavior.
- Introduce a new response wrapper.
- Replace the existing error-handling system.
- Restructure feature modules unnecessarily.

Do not migrate the project to a new architectural pattern as part of documentation integration.

The documentation system must adapt to the existing application.

### 3. Install and configure Swagger

If not already installed:

```
npm install @nestjs/swagger
```

Configure the Swagger CLI plugin only if compatible with the existing build configuration.

Do not overwrite existing compiler plugins or NestJS CLI settings. Merge the configuration carefully.

Use the existing DTOs wherever possible.

If the application has DTOs without documentation metadata, use the CLI plugin to infer metadata where possible.

Add explicit Swagger decorators only where necessary.

If the project uses custom validation or schema libraries, do not replace them simply to adopt Swagger. Find a compatible documentation approach.

### 4. Trace the actual response structures

This is one of the most important integration requirements.

Do not generate response DTOs by guessing what an endpoint probably returns.

For every endpoint, trace:

```
Database Model
      ↓
Repository
      ↓
Service
      ↓
Controller
      ↓
Interceptors / Serialization
      ↓
Actual HTTP Response
```

Examine the existing implementation and identify:

- Actual returned fields.
- Nested objects and relationships.
- Fields excluded from responses.
- Response transformations.
- Wrapper structures, if implemented.
- Pagination formats.
- Date and monetary value serialization.
- Nullable and optional properties.
- Actual success and error status codes.

If an endpoint returns a transformed object, document that transformed object.

If different endpoints use different response structures, preserve those differences.

Do not impose a generic response format such as `{ success, message, data }` on existing endpoints.

Do not change existing responses merely to make the Swagger documentation uniform.

Create dedicated response DTOs only where they are useful and accurately represent the existing HTTP contract.

If the application has no explicit response DTOs, derive them from the actual controller output and transformations.

### 5. Document all existing endpoints

Inspect every controller and identify all registered routes.

For each endpoint, document:

- HTTP method.
- Full path, including global prefixes and versioning.
- Summary.
- Description where necessary.
- Tags.
- Path parameters.
- Query parameters.
- Request body.
- Response schemas.
- HTTP status codes.
- Authentication requirements.
- Relevant error responses.

Include endpoints from all feature modules.

Do not document only the authentication or user modules and consider the task complete.

Account for:

- Global prefixes.
- URI or header-based versioning.
- Controller-level route prefixes.
- Controller-level guards.
- Method-level guards.
- Public route decorators.
- Custom decorators affecting authentication.

Avoid documenting internal or intentionally excluded routes as public API endpoints.

### 6. Add Scalar without replacing the existing documentation setup unnecessarily

Generate the OpenAPI document using `SwaggerModule.createDocument()`.

Serve the JSON at:

`/api/openapi.json`

Serve Scalar at:

`/api/docs`

If Swagger UI already exists, preserve it unless there is an explicit requirement to replace it.

If the project has an existing API prefix or versioning scheme, configure the documentation URLs consistently.

Ensure the generated OpenAPI document uses the actual API server URL.

### 7. Preserve authentication behavior

Inspect the existing authentication implementation.

Determine:

- Whether JWT Bearer authentication is used.
- Whether session cookies are used.
- Which endpoints are public.
- Which endpoints require authentication.
- Whether authorization is role-based or permission-based.

Register the corresponding OpenAPI security schemes.

Do not assume every controller is protected.

Do not add authentication requirements to public endpoints.

Do not alter existing guards or authorization logic.

### 8. Verify documentation against the implementation

Run the existing tests before and after integration.

Add documentation E2E tests to check:

- OpenAPI JSON accessibility.
- Scalar HTML accessibility.
- Presence of all expected endpoints.
- Correct request schemas.
- Accurate response schemas.
- Authentication definitions.
- Correct HTTP status codes.
- Correct API versioning and prefixes.

Compare representative generated responses with actual controller responses.

Fix documentation mismatches rather than modifying working business logic to fit inaccurate documentation.

### 9. Update the existing README

Preserve useful existing documentation.

Add or update:

- API documentation URLs.
- Endpoint overview grouped by feature.
- Authentication instructions.
- Development and testing commands where necessary.
- Environment configuration where necessary.

Do not discard existing project-specific setup or deployment instructions.

### 10. Final integration report

After implementation, provide:

1. Dependencies installed.
2. Files created.
3. Files modified.
4. Documentation URLs.
5. Features and endpoints documented.
6. Authentication schemes configured.
7. Tests executed and their results.
8. Any endpoints that could not be accurately documented and why.

Do not claim full documentation coverage unless all intended endpoints have been inspected and accounted for.

---

# INSTRUCTION 4: Integrating API Documentation into an EXISTING Express.js Project

### Objective

Introduce automatically generated OpenAPI documentation into an existing Express.js application using:

- Zod.
- `@asteasolutions/zod-to-openapi`.
- Scalar.
- Existing Express routing and middleware.

The integration must preserve the current project architecture and avoid placing OpenAPI definitions inside route files.

### 1. Audit the existing project before implementation

Inspect:

- `package.json`.
- TypeScript configuration.
- Application entry point.
- Express application initialization.
- Server startup.
- All route files.
- Controllers.
- Services.
- Repositories.
- Database models and schemas.
- Prisma schema or ORM models.
- Existing request validation.
- Error-handling middleware.
- Authentication middleware.
- Authorization middleware.
- Response serialization.
- Pagination utilities.
- Existing tests.
- README.

Understand the actual application structure before making architectural decisions.

Identify all mounted routers and their complete paths.

Account for:

- Global API prefixes.
- API versioning.
- Nested routers.
- Route-level middleware.
- Authentication requirements.
- Public endpoints.

Do not assume the paths inside route files are the complete public API paths.

### 2. Preserve the existing architecture

Do not rebuild the Express application.

Do not unnecessarily change:

- Route registration.
- Controller implementations.
- Service logic.
- Repository logic.
- Database models.
- Authentication.
- Error handling.
- Response formats.
- Existing validation libraries.
- Existing middleware.

If the project already uses Zod, reuse the existing schemas.

If it uses Joi, Yup, express-validator or another validation library, assess whether the current validation setup can be retained.

Do not replace working validation logic simply for documentation.

If a migration to Zod is genuinely necessary, propose it separately and obtain approval before changing the validation architecture.

### 3. Install the documentation dependencies

If the project does not already have them:

```
npm install zod @asteasolutions/zod-to-openapi @scalar/express-api-reference
```

Ensure the versions are compatible with the existing Zod version and project runtime.

Follow the library's required initialization for extending Zod with OpenAPI functionality.

Avoid repeatedly extending Zod in multiple feature files. Initialize it centrally.

### 4. Establish a centralized OpenAPI system

Create a documentation directory without disrupting existing module organization.

For example:

```
src/
├── core/
│   └── openapi/
│       ├── registry.ts
│       ├── config.ts
│       ├── reference.ts
│       ├── security.ts
│       └── schemas/
│
├── modules/
│   ├── auth/
│   │   ├── auth.routes.ts
│   │   ├── auth.controller.ts
│   │   ├── auth.service.ts
│   │   ├── auth.repository.ts
│   │   └── auth.openapi.ts
│   │
│   ├── wallet/
│   │   ├── wallet.routes.ts
│   │   ├── wallet.controller.ts
│   │   ├── wallet.service.ts
│   │   ├── wallet.repository.ts
│   │   └── wallet.openapi.ts
│   │
│   └── ...
│
├── app.ts
└── server.ts
```

Adapt this structure to the existing project.

The central registry must collect the endpoint definitions from the feature modules and generate one complete OpenAPI document.

### 5. Document existing endpoints outside route files

For each existing feature, introduce a corresponding `*.openapi.ts` file.

This file must register the existing endpoints and their metadata.

Example:

```
registry.registerPath({
  method: 'post',
  path: '/api/v1/users',
  tags: ['Users'],
  summary: 'Create a user',
  request: {
    body: {
      content: {
        'application/json': {
          schema: CreateUserSchema,
        },
      },
    },
  },
  responses: {
    201: {
      description: 'User created',
      content: {
        'application/json': {
          schema: ActualUserResponseSchema,
        },
      },
    },
  },
});
```

This is an illustrative example. Use the actual project path, schemas, response status and response body.

Keep the existing route file focused on route registration and middleware.

For example:

```
router.post(
  '/',
  authenticate,
  validate(CreateUserSchema),
  createUserController,
);
```

Do not add large Swagger objects to existing route files.

Do not create a second independent set of validation schemas just for OpenAPI.

### 6. Inspect the actual response structures — mandatory

Before writing response schemas, trace each endpoint through the actual implementation.

Follow:

```
Database Model
      ↓
Repository
      ↓
Service
      ↓
Controller
      ↓
Response Middleware / Serialization
      ↓
Actual HTTP Response
```

This inspection is mandatory.

Determine what the application actually sends to the client.

Pay particular attention to:

- Whether responses are wrapped.
- Actual response property names.
- Nested data structures.
- Arrays and relationships.
- Pagination metadata.
- Date serialization.
- Decimal and monetary serialization.
- Nullable fields.
- Optional fields.
- Status codes.
- Error response formats.

Do not create a generic response schema and apply it to every endpoint.

Do not assume the existence of a `success`, `message` or `data` property.

For example, if an existing controller returns:

```
res.status(200).json({
  id: wallet.id,
  currency: wallet.currency,
  availableBalance: wallet.availableBalance.toString(),
  lockedBalance: wallet.lockedBalance.toString(),
});
```

The documented response must represent those exact HTTP fields and types.

It must not document the underlying Prisma Decimal values as JSON numbers if the controller serializes them as strings.

Likewise, if the application has a centralized response helper, inspect its actual implementation and document the resulting output.

Document only fields intentionally exposed to API consumers.

Do not expose passwords, token hashes, internal database identifiers or other sensitive fields merely because they exist in the model.

### 7. Reuse existing validation schemas

If Zod is already used, extend the existing schemas for OpenAPI.

Where possible:

- Reuse request schemas.
- Reuse query schemas.
- Reuse parameter schemas.
- Reuse response schemas where they accurately represent actual responses.
- Infer TypeScript types from schemas.

If a response schema does not currently exist, create one based on the actual controller output.

If validation is performed using another library, preserve its behavior and avoid silently introducing conflicting validation rules.

The generated documentation must not describe constraints that the application does not enforce.

### 8. Document authentication accurately

Inspect the existing authentication middleware.

Determine which endpoints require:

- JWT Bearer tokens.
- Session cookies.
- API keys.
- Other authentication mechanisms.

Register the corresponding security schemes in OpenAPI.

Apply security requirements at the correct endpoint level.

Public endpoints must remain public in the documentation.

Protected endpoints must clearly indicate their authentication requirements.

Do not change authentication middleware as part of this task.

### 9. Generate and expose Scalar documentation

Create a central documentation route.

Expose:

- `/api/openapi.json`
- `/api/docs`

The OpenAPI JSON must be generated from the registered endpoint definitions.

Scalar must consume that generated specification.

Ensure that:

- All existing documented feature modules are registered.
- The full API prefix is correct.
- Versioned routes are correct.
- The configured server URL is correct.
- Authentication is usable through Scalar.
- Request execution targets the correct running environment.

Do not hardcode a production URL as the only server if the project supports multiple environments.

### 10. Handle Express-specific route discovery carefully

Express does not automatically expose sufficient route and response metadata for a complete OpenAPI specification.

Do not claim that adding Scalar automatically documents existing Express routes.

Every intended endpoint must be registered in the OpenAPI registry.

Use a predictable module registration mechanism so new modules can register their documentation without creating one enormous central file.

Where possible, add a verification mechanism that detects differences between mounted application routes and documented routes.

Do not attempt to infer complex response schemas solely from Express route definitions.

### 11. Add documentation tests

Add tests that verify:

- The OpenAPI JSON endpoint works.
- Scalar serves successfully.
- Expected routes are present.
- HTTP methods and paths are correct.
- Request schemas are correct.
- Response schemas reflect actual implementation.
- Security requirements are correct.
- API versioning and prefixes are correct.
- Important error responses are documented.

For representative endpoints, execute real integration tests and compare the actual HTTP response against the documented response schema.

### 12. Update the existing README

Preserve the existing README content.

Add or update:

- API documentation access URLs.
- Endpoint overview grouped by module.
- Authentication instructions.
- Environment configuration where necessary.
- Development commands.
- Documentation generation and testing instructions.

Keep the README practical and concise.

Do not duplicate the entire generated API reference inside it.

### 13. Final integration report

After implementation, provide:

1. Existing architecture inspected.
2. Dependencies installed or reused.
3. Files created.
4. Files modified.
5. Endpoints discovered.
6. Endpoints documented.
7. Actual response structures inspected.
8. Authentication schemes configured.
9. Documentation URLs.
10. Tests executed and their results.
11. Any undocumented endpoints and the reasons they were excluded.

Do not claim the integration is complete if some existing endpoints have not been inspected or documented.

---

# Global Rules Applying to All Implementations

These requirements override any implementation shortcut.

1. **No manual Swagger YAML:** Generate OpenAPI from application code and schemas.
2. **No route-file clutter:** Express route files must not contain OpenAPI registration objects. NestJS controllers should contain only concise, necessary documentation metadata.
3. **No invented response structures:** Examine the actual database models, repositories, services, controllers and response transformations before creating response schemas.
4. **No forced response standardization:** Do not introduce a generic `{ success, message, data }` response format unless the application already implements it.
5. **No breaking changes:** Especially for existing projects, documentation integration must not alter existing application behavior or HTTP contracts.
6. **One source of truth:** Reuse validation schemas and actual response DTOs wherever possible. Avoid duplicate definitions that can drift.
7. **Complete endpoint coverage:** Inspect every intended public API endpoint, not just a sample of routes.
8. **Accurate authentication:** Document public and protected endpoints according to actual middleware, guards and authorization rules.
9. **Real API testing:** Scalar must execute real HTTP requests against the running application, not mocked responses.
10. **Test the documentation:** The generated OpenAPI document and Scalar interface must be covered by automated tests.
11. **Environment awareness:** Keep development, staging and production API server URLs configurable.
12. **Production security:** Consider whether documentation should be public, restricted or disabled in production. Never expose secrets or sensitive internal implementation details through OpenAPI.
13. **No unnecessary refactoring:** Do not use documentation integration as an excuse to restructure unrelated application code.
14. **Explain implementation decisions:** Report what was implemented, what was reused, what was changed and any limitations encountered.

**Expected final result:** A maintainable, interactive, code-first API documentation system that accurately reflects the actual application, can be used to execute endpoints, and stays close to the application's source of truth without requiring a manually maintained Swagger YAML file.