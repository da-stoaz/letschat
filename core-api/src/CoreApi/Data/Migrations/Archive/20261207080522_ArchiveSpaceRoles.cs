using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace CoreApi.Data.Migrations.Archive
{
    /// <inheritdoc />
    public partial class ArchiveSpaceRoles : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.CreateTable(
                name: "archive_channel_role_access",
                columns: table => new
                {
                    access_key = table.Column<string>(type: "text", nullable: false),
                    channel_id = table.Column<long>(type: "bigint", nullable: false),
                    role_id = table.Column<long>(type: "bigint", nullable: false),
                    server_id = table.Column<long>(type: "bigint", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_archive_channel_role_access", x => x.access_key);
                });

            migrationBuilder.CreateTable(
                name: "archive_space_member_role",
                columns: table => new
                {
                    assignment_key = table.Column<string>(type: "text", nullable: false),
                    role_id = table.Column<long>(type: "bigint", nullable: false),
                    server_id = table.Column<long>(type: "bigint", nullable: false),
                    user_identity = table.Column<string>(type: "text", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_archive_space_member_role", x => x.assignment_key);
                });

            migrationBuilder.CreateTable(
                name: "archive_space_role",
                columns: table => new
                {
                    id = table.Column<long>(type: "bigint", nullable: false),
                    server_id = table.Column<long>(type: "bigint", nullable: false),
                    name = table.Column<string>(type: "text", nullable: false),
                    color = table.Column<string>(type: "text", nullable: true),
                    permissions = table.Column<long>(type: "bigint", nullable: false),
                    position = table.Column<long>(type: "bigint", nullable: false),
                    legacy_moderator = table.Column<bool>(type: "boolean", nullable: false),
                    created_at = table.Column<long>(type: "bigint", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_archive_space_role", x => x.id);
                });

            migrationBuilder.CreateIndex(
                name: "IX_archive_channel_role_access_server_id",
                table: "archive_channel_role_access",
                column: "server_id");

            migrationBuilder.CreateIndex(
                name: "IX_archive_space_member_role_server_id",
                table: "archive_space_member_role",
                column: "server_id");

            migrationBuilder.CreateIndex(
                name: "IX_archive_space_role_server_id",
                table: "archive_space_role",
                column: "server_id");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(
                name: "archive_channel_role_access");

            migrationBuilder.DropTable(
                name: "archive_space_member_role");

            migrationBuilder.DropTable(
                name: "archive_space_role");
        }
    }
}
