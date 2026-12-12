using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace CoreApi.Data.Migrations
{
    /// <inheritdoc />
    public partial class SpaceStorage : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<long>(
                name: "SpaceStorageLimitMiB",
                table: "SystemConfig",
                type: "bigint",
                nullable: false,
                defaultValue: 0L);

            migrationBuilder.AddColumn<long>(
                name: "ServerId",
                table: "PendingUploads",
                type: "bigint",
                nullable: true);

            migrationBuilder.AddColumn<long>(
                name: "ServerId",
                table: "ConfirmedUploads",
                type: "bigint",
                nullable: true);

            migrationBuilder.CreateIndex(
                name: "IX_PendingUploads_ServerId",
                table: "PendingUploads",
                column: "ServerId");

            migrationBuilder.CreateIndex(
                name: "IX_ConfirmedUploads_ServerId",
                table: "ConfirmedUploads",
                column: "ServerId");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropIndex(
                name: "IX_PendingUploads_ServerId",
                table: "PendingUploads");

            migrationBuilder.DropIndex(
                name: "IX_ConfirmedUploads_ServerId",
                table: "ConfirmedUploads");

            migrationBuilder.DropColumn(
                name: "SpaceStorageLimitMiB",
                table: "SystemConfig");

            migrationBuilder.DropColumn(
                name: "ServerId",
                table: "PendingUploads");

            migrationBuilder.DropColumn(
                name: "ServerId",
                table: "ConfirmedUploads");
        }
    }
}
